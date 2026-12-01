import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { accept, adoptDecision, genesis, makeEnv, switchRules, testRegistry, tick } from '../src/index.ts';
import type {
  AcceptResult,
  AdoptResult,
  CommitBundle,
  DecisionAdoptionV1,
  DecisionRequestV1,
  DecisionResultV1,
  Env,
  G1Params,
  JobRow,
  OrderRow,
  PublicReceipt,
  RuleRegistry,
  StateDump,
  SwitchRulesResult,
  WorldState,
} from '../src/index.ts';

// ---------------------------------------------------------------------------
// The G1 fixture (the only fixture files this package's tests read besides
// fixtures/scenarios and fixtures/golden in scenarios.test.ts)
// ---------------------------------------------------------------------------
export const G1_PARAMS = JSON.parse(
  readFileSync(new URL('../../../fixtures/g1/params.json', import.meta.url), 'utf8'),
) as G1Params;
export const G1_SEED = readFileSync(new URL('../../../fixtures/g1/seed.txt', import.meta.url), 'utf8').trim();

type ParamsPatch = {
  width?: string;
  height?: string;
  resource?: string;
  lifespanEnd?: string;
  balances?: Partial<G1Params['balances']>;
  principals?: { [p: string]: string[] };
  limits?: Partial<G1Params['limits']>;
};

/** A derived test world: G1 params with some fields replaced (profile §4.1). */
export function paramsWith(patch: ParamsPatch): G1Params {
  return {
    ...G1_PARAMS,
    ...(patch.width === undefined ? {} : { width: patch.width }),
    ...(patch.height === undefined ? {} : { height: patch.height }),
    ...(patch.resource === undefined ? {} : { resource: patch.resource }),
    ...(patch.lifespanEnd === undefined ? {} : { lifespanEnd: patch.lifespanEnd }),
    balances: { ...G1_PARAMS.balances, ...patch.balances },
    principals: patch.principals ?? G1_PARAMS.principals,
    limits: { ...G1_PARAMS.limits, ...patch.limits },
  };
}

// ---------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------
export type OpJson =
  | { kind: 'TRANSFER'; to: string; resource: string; qty: string }
  | { kind: 'MOVE'; toX: string; toY: string };
export type StageJson = { after: string; ops: OpJson[] };
export type CommandJson = { schema: 'command-v1'; key: string; actor: string; expiresTick: string; plan: StageJson[] };
export type CancelJson = { schema: 'cancel-v2'; key: string; targetKey: string };

export const transfer = (to: string, qty: string | number, resource = 'grain'): OpJson => ({
  kind: 'TRANSFER',
  to,
  resource,
  qty: String(qty),
});
export const move = (x: string | number, y: string | number): OpJson => ({ kind: 'MOVE', toX: String(x), toY: String(y) });
export const stage = (after: string | number, ...ops: OpJson[]): StageJson => ({ after: String(after), ops });
export const command = (key: string, actor: string, expiresTick: string | number, ...plan: StageJson[]): CommandJson => ({
  schema: 'command-v1',
  key,
  actor,
  expiresTick: String(expiresTick),
  plan,
});
/** cancel-v2: stop the command the same principal had accepted under `targetKey` (profile §6.2). */
export const cancel = (key: string, targetKey: string): CancelJson => ({ schema: 'cancel-v2', key, targetKey });

/** The spec §7 commands. */
export const K1_TEXT =
  '{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}';
export const K1 = command('k1', 'A', 9, stage(0, transfer('B', 3)), stage(4, transfer('G', 2)));
export const K2 = command('k2', 'A', 9, stage(0, transfer('B', 8)));

// ---------------------------------------------------------------------------
// decision-adoption-v1 envelopes, built by hand (core does not know @mw/decision)
// ---------------------------------------------------------------------------
export const WORLD_ID = 'w-test';

type Writable<T> = { -readonly [K in keyof T]: T[K] };
export type AdoptionJson = { schema: 'decision-adoption-v1'; request: Writable<DecisionRequestV1>; result: Writable<DecisionResultV1> };

/**
 * A well-formed, adoptable envelope: a resolved boolean `true` for request `requestId`,
 * observed at tick 0 with deadline 100. `request` / `result` override single fields.
 */
export function adoption(
  requestId: string,
  request: Partial<DecisionRequestV1> = {},
  result: Partial<DecisionResultV1> = {},
): AdoptionJson {
  const input = request.input ?? { question: 'may-transfer', actor: 'A', to: 'B', qty: '3' };
  const req: Writable<DecisionRequestV1> = {
    schemaVersion: '1',
    worldId: WORLD_ID,
    requestId,
    use: 'exec-condition',
    role: 'judge',
    subject: 'A',
    observedTick: '0',
    input,
    inputDigest: indepH('decision-input-v1', input),
    allowedResultType: 'boolean',
    deadlineTick: '100',
    ...request,
  };
  const res: Writable<DecisionResultV1> = {
    worldId: req.worldId,
    requestId: req.requestId,
    inputDigest: req.inputDigest,
    providerId: 'stub/rule',
    providerVersion: '1',
    policyVersion: 'p1',
    status: 'resolved',
    resultType: req.allowedResultType,
    value: true,
    evidenceRefs: [],
    ...result,
  };
  return { schema: 'decision-adoption-v1', request: req, result: res } satisfies DecisionAdoptionV1;
}

// ---------------------------------------------------------------------------
// Independent C1 / H / hash tree, sharing no code with src/
// ---------------------------------------------------------------------------
export function indepC1(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(indepC1).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${indepC1(o[k])}`)
      .join(',')}}`;
  }
  if (typeof v !== 'string' && typeof v !== 'boolean' && v !== null) throw new Error(`not a C1 value: ${typeof v}`);
  return JSON.stringify(v);
}

export function indepH(domain: string, ...items: unknown[]): string {
  return createHash('sha256')
    .update(Buffer.from(indepC1([domain, ...items]), 'utf8'))
    .digest('hex');
}

const HEX256 = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function indepRoot(domain: 'state' | 'control', tables: { readonly [t: string]: readonly (readonly [unknown, unknown])[] }): string {
  const tableHashes = Object.keys(tables)
    .sort()
    .map((table) => {
      const buckets = new Map<string, { key: unknown; c1: Buffer; rowHash: string }[]>();
      for (const [key, row] of tables[table]!) {
        const b = indepH('bucket', table, key).slice(0, 2);
        const list = buckets.get(b) ?? [];
        list.push({ key, c1: Buffer.from(indepC1(key), 'utf8'), rowHash: indepH('row', table, key, row) });
        buckets.set(b, list);
      }
      const bucketHashes = HEX256.map((b) => {
        const list = (buckets.get(b) ?? []).sort((x, y) => Buffer.compare(x.c1, y.c1));
        return indepH(
          'bucket-v1',
          table,
          b,
          list.map((e) => [e.key, e.rowHash]),
        );
      });
      return [table, indepH('table-v1', table, bucketHashes)];
    });
  return indepH('root-v1', domain, tableHashes);
}

/** Both roots recomputed from a dump by the independent implementation above. */
export function indepRoots(dump: StateDump): { stateRoot: string; controlRoot: string } {
  return { stateRoot: indepRoot('state', dump.state), controlRoot: indepRoot('control', dump.control) };
}

/** Structural snapshot of everything observable in a state. */
export function snapshotOf(state: WorldState): string {
  return indepC1({ dump: state.dump(), head: state.head() });
}

/** Assert that the incremental hash tree equals both from-scratch recomputations (and that the derived indexes match the rows). */
export function expectRootsConsistent(state: WorldState): void {
  const incremental = { stateRoot: state.stateRoot, controlRoot: state.controlRoot };
  expect(state.recomputeRoots()).toEqual(incremental);
  expect(indepRoots(state.dump())).toEqual(incremental);
  expectIndexesMatchRows(state);
}

const INT_STRING = /^(0|[1-9][0-9]*)$/;
const isIntText = (v: unknown): v is string => typeof v === 'string' && INT_STRING.test(v) && BigInt(v) <= 2n ** 63n - 1n;

/**
 * The derived (non-hashed) indexes of a state against the rows: the state's own
 * from-scratch rebuild (`assertIndexesConsistent`) and, independently, the
 * answers of every index query recomputed here by scanning the dumped rows.
 */
export function expectIndexesMatchRows(state: WorldState, extraPrincipals: readonly string[] = []): void {
  state.assertIndexesConsistent();
  const control = state.dump().control as { [t: string]: readonly (readonly [unknown, Record<string, unknown>])[] };
  // pending jobs, in (dueTick, enqueueSeq, UTF-8 bytes of C1(key)) order
  const pending = control['job']!.filter(([, row]) => row['status'] === 'pending');
  if (pending.some(([, row]) => !isIntText(row['dueTick']) || !isIntText(row['enqueueSeq']))) {
    expect(() => state.pendingJobs()).toThrow(/not an IntString/);
  } else {
    const want = pending
      .map(([key, row]) => ({ key: indepC1(key), due: BigInt(row['dueTick'] as string), seq: BigInt(row['enqueueSeq'] as string) }))
      .sort((a, b) =>
        a.due !== b.due ? (a.due < b.due ? -1 : 1) : a.seq !== b.seq ? (a.seq < b.seq ? -1 : 1) : Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)),
      );
    const view = (list: readonly { key: unknown; dueTick: bigint; enqueueSeq: bigint }[]): [string, bigint, bigint][] =>
      list.map((p) => [indepC1(p.key), p.dueTick, p.enqueueSeq]);
    expect(view(state.pendingJobs())).toEqual(want.map((w) => [w.key, w.due, w.seq]));
    for (const t of new Set([0n, ...want.map((w) => w.due), ...want.map((w) => w.due - 1n)])) {
      if (t < 0n) continue;
      expect(view(state.duePendingJobs(t))).toEqual(want.filter((w) => w.due <= t).map((w) => [w.key, w.due, w.seq]));
    }
  }
  // live orders, world-wide and per issuer principal; pending cancel jobs per issuer principal
  const live = control['order']!.filter(([, row]) => row['status'] === 'pending' || row['status'] === 'waiting');
  expect(state.liveOrderCount()).toBe(live.length);
  const issuerOf = (row: Record<string, unknown>): unknown => (Array.isArray(row['issuer']) ? (row['issuer'] as unknown[])[0] : undefined);
  const cancels = control['job']!.filter(([, row]) => row['kind'] === 'cancel' && row['status'] === 'pending');
  const inbox = control['inbox']!;
  const principals = new Set<string>(['pA', 'pB', 'pG', 'pX', ...extraPrincipals]);
  for (const [, row] of [...control['order']!, ...cancels]) if (typeof issuerOf(row) === 'string') principals.add(issuerOf(row) as string);
  for (const [, row] of inbox) if (typeof row['principalId'] === 'string') principals.add(row['principalId']);
  for (const p of principals) {
    const orders = live.filter(([, row]) => issuerOf(row) === p).length;
    const pendingCancels = cancels.filter(([, row]) => issuerOf(row) === p).length;
    expect(state.liveOrderCountOf(p), `live orders of ${p}`).toBe(orders);
    expect(state.pendingCancelCountOf(p), `pending cancel jobs of ${p}`).toBe(pendingCancels);
    expect(state.liveUnitCountOf(p), `live units of ${p}`).toBe(orders + pendingCancels);
  }
  // overdue pending cancel jobs per issuer principal (dueTick <= t), for every due tick present, the one before, and the current tick
  const dueTicks = new Set<bigint>([0n]);
  const clock = state.get('clock', 'clock'); // bare test states may have no clock row
  if (clock !== undefined && isIntText(clock.tick)) dueTicks.add(BigInt(clock.tick));
  for (const [, row] of cancels) if (isIntText(row['dueTick'])) for (const d of [BigInt(row['dueTick']), BigInt(row['dueTick']) - 1n]) if (d >= 0n) dueTicks.add(d);
  for (const p of principals) {
    for (const t of dueTicks) {
      const want = cancels.filter(([, row]) => issuerOf(row) === p && isIntText(row['dueTick']) && BigInt(row['dueTick']) <= t).length;
      expect(state.overdueCancelCountOf(p, t), `overdue cancels of ${p} at ${t.toString()}`).toBe(want);
    }
  }
  // pending cancel jobs per target order, for every order and every target named by a cancel job
  const targets = new Set<string>(['o/none']);
  for (const [key] of control['order']!) if (typeof key === 'string') targets.add(key);
  for (const [, row] of control['job']!) if (row['kind'] === 'cancel' && typeof row['orderId'] === 'string') targets.add(row['orderId']);
  for (const o of targets) {
    expect(state.pendingCancelCountFor(o), `pending cancel jobs on ${o}`).toBe(cancels.filter(([, row]) => row['orderId'] === o).length);
  }
  // inbox rows per (principal, eligibleTick), for every tick present, the next ones, and malformed values
  const ticks = new Set<string>(['0', '1', 'x', '01']);
  for (const [, row] of inbox) {
    if (typeof row['eligibleTick'] === 'string') ticks.add(row['eligibleTick']);
    if (isIntText(row['eligibleTick'])) ticks.add((BigInt(row['eligibleTick']) + 1n).toString());
  }
  for (const p of principals) {
    for (const t of ticks) {
      expect(state.inboxCountOf(p, t), `inbox rows of ${p} at ${t}`).toBe(inbox.filter(([, row]) => row['principalId'] === p && row['eligibleTick'] === t).length);
    }
  }
}

/** rowHash(table, key, row) computed independently (profile §5): the beforeHash of a change item. */
export const indepRowHash = (table: string, key: unknown, row: unknown): string => indepH('row', table, key, row);

// ---------------------------------------------------------------------------
// A small driver that keeps the live state and the recorded history
// ---------------------------------------------------------------------------
export class World {
  readonly env: Env;
  readonly genesisState: WorldState;
  state: WorldState;
  readonly commits: CommitBundle[] = [];

  /** Uses `testRegistry()` (r2 v1 + the test alias v2) unless a registry is given. */
  constructor(params: G1Params = G1_PARAMS, seed: string = G1_SEED, registry: RuleRegistry = testRegistry()) {
    this.env = makeEnv(seed, params, registry);
    const g = genesis(this.env);
    this.genesisState = g.state;
    this.state = g.state;
    this.commits.push(g.commit);
  }

  /** Submit a payload object (serialized with JSON.stringify) or raw text/bytes. */
  accept(as: string, payload: object | string | Uint8Array): AcceptResult {
    const body = typeof payload === 'string' || payload instanceof Uint8Array ? payload : JSON.stringify(payload);
    const before = this.state;
    const snapshot = snapshotOf(before);
    const result = accept(before, this.env, as, body);
    expect(snapshotOf(before)).toBe(snapshot); // purity
    if (result.code === 'ACCEPTED') {
      this.state = result.state;
      this.commits.push(result.commit);
    }
    return result;
  }

  /** Submit and require ACCEPTED; returns the receipt. */
  mustAccept(as: string, payload: object | string): PublicReceipt {
    const result = this.accept(as, payload);
    if (result.code !== 'ACCEPTED') throw new Error(`expected ACCEPTED, got ${JSON.stringify(result)}`);
    return result.receipt;
  }

  /** Advance n ticks; returns the commit bundles of those ticks. */
  tick(n = 1): CommitBundle[] {
    const out: CommitBundle[] = [];
    for (let i = 0; i < n; i++) {
      const before = this.state;
      const snapshot = snapshotOf(before);
      const result = tick(before, this.env);
      expect(snapshotOf(before)).toBe(snapshot); // purity
      this.state = result.state;
      this.commits.push(result.commit);
      out.push(result.commit);
    }
    return out;
  }

  /** switchRules with the purity check; keeps the commit on success. */
  switchRules(digest: string): SwitchRulesResult {
    const before = this.state;
    const snapshot = snapshotOf(before);
    const result = switchRules(before, this.env, digest);
    expect(snapshotOf(before)).toBe(snapshot); // purity
    if (result.code === 'RULES_SWITCHED') {
      this.state = result.state;
      this.commits.push(result.commit);
    }
    return result;
  }

  /** adoptDecision with the purity check; keeps the commit on success. */
  adopt(payload: object | string | Uint8Array, worldId: string = WORLD_ID): AdoptResult {
    const body = typeof payload === 'string' || payload instanceof Uint8Array ? payload : JSON.stringify(payload);
    const before = this.state;
    const snapshot = snapshotOf(before);
    const result = adoptDecision(before, this.env, worldId, body);
    expect(snapshotOf(before)).toBe(snapshot); // purity
    if (result.code === 'ADOPTED') {
      this.state = result.state;
      this.commits.push(result.commit);
    }
    return result;
  }

  /** "A/B/G" balances of the world resource. */
  abg(): string {
    const q = (a: string): string => this.state.get('balance', [a, this.env.params.resource])?.qty ?? '-';
    return `${q('A')}/${q('B')}/${q('G')}`;
  }

  order(orderId: string): OrderRow {
    const row = this.state.get('order', orderId);
    if (row === undefined) throw new Error(`no order ${orderId}`);
    return row;
  }

  job(jobId: string): JobRow {
    const row = this.state.get('job', jobId);
    if (row === undefined) throw new Error(`no job ${jobId}`);
    return row;
  }

  pendingJobs(): string[] {
    return this.state
      .rows('job')
      .filter((j) => j.status === 'pending')
      .map((j) => j.jobId);
  }

  position(actorId: string): string {
    const b = this.state.get('body', actorId);
    return b === undefined ? 'none' : `${b.x},${b.y}`;
  }

  get tickNo(): string {
    return this.state.head().tick;
  }
}
