// Shared tooling for the g2 / r3 tests: the G2 fixture, derived parameter sets,
// payload builders for the r3 ops, a driver with purity checks, and an
// independent implementation of the g2 generator (terrain, placement, sites)
// written with plain JavaScript numbers and node:crypto, sharing no code with src/.
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { accept, genesis, makeWorldEnv, switchRules, testRegistry, tick } from '../src/index.ts';
import type { AcceptResult, CommitBundle, G2Params, PublicReceipt, RuleRegistry, SwitchRulesResult, WorldEnv, WorldState } from '../src/index.ts';
import { indepH, snapshotOf } from './helpers.ts';
import type { OpJson } from './helpers.ts';

// ---------------------------------------------------------------------------
// The G2 fixture (read-only)
// ---------------------------------------------------------------------------
export const G2_PARAMS = JSON.parse(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url), 'utf8')) as G2Params;
export const G2_SEED = readFileSync(new URL('../../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();

/** Digests derived by hand from phase2-rules-m3 §1. */
export const GEN_G2 = indepH('gen-v1', { id: 'g2', version: '10' });
export const RULES_R14 = indepH('rules-v1', { id: 'r14', version: '1' });
export const RULES_R14V2 = indepH('rules-v1', { id: 'r14', version: '2' });

type Writable<T> = { -readonly [K in keyof T]: T[K] };
export type G2Patch = {
  map?: Partial<G2Params['map']>;
  calendar?: Partial<G2Params['calendar']>;
  settlements?: Partial<G2Params['settlements']>;
  npcsPerSettlement?: string;
  start?: Partial<G2Params['start']>;
  laws?: Partial<Writable<G2Params['laws']>>;
  principals?: { [p: string]: string[] };
  limits?: Partial<G2Params['limits']>;
  market?: Partial<Omit<G2Params['market'], 'stock' | 'target' | 'price'>> & {
    stock?: Partial<G2Params['market']['stock']>;
    target?: Partial<G2Params['market']['target']>;
    price?: Partial<G2Params['market']['price']>;
  };
  keep?: Partial<G2Params['keep']>;
  population?: Partial<G2Params['population']>;
  tax?: Partial<G2Params['tax']>;
  rumour?: Partial<G2Params['rumour']>;
  muse?: Partial<G2Params['muse']>;
  contract?: Partial<G2Params['contract']>;
  research?: Partial<G2Params['research']>;
};

/** A derived g2 world: G2 params with some fields replaced. */
export function g2With(patch: G2Patch, base: G2Params = G2_PARAMS): G2Params {
  return {
    schema: 'g2-params-v10',
    map: { ...base.map, ...patch.map },
    calendar: { ...base.calendar, ...patch.calendar },
    settlements: { ...base.settlements, ...patch.settlements },
    npcsPerSettlement: patch.npcsPerSettlement ?? base.npcsPerSettlement,
    start: { ...base.start, ...patch.start },
    laws: { ...base.laws, ...patch.laws },
    principals: patch.principals ?? base.principals,
    limits: { ...base.limits, ...patch.limits },
    market: {
      ...base.market,
      ...patch.market,
      stock: { ...base.market.stock, ...patch.market?.stock },
      target: { ...base.market.target, ...patch.market?.target },
      price: { ...base.market.price, ...patch.market?.price },
    },
    keep: { ...base.keep, ...patch.keep },
    population: { ...base.population, ...patch.population },
    tax: { ...base.tax, ...patch.tax },
    rumour: { ...base.rumour, ...patch.rumour },
    muse: { ...base.muse, ...patch.muse },
    contract: { ...base.contract, ...patch.contract },
    research: { ...base.research, ...patch.research },
  };
}

/**
 * No background population and no head tax (phase1-rules-m4 §10 allows it where they
 * would spoil a scenario's intent): the worlds of the M1–M3 tests keep their numbers.
 * The rumour cannot be switched off (cellsPerDay >= 1); it only writes board rows.
 */
export const NO_M4: Pick<G2Patch, 'population' | 'tax'> = { population: { start: '0' }, tax: { head: '0', wealthPerMille: '0' } };

/**
 * Markets that never trade: empty, unpaid, prices pinned at 1000 (priceMin =
 * priceMax, so they never move) and a keep of 1000 (nobody has a surplus to
 * sell). Worlds of the M1 / M2 tests use it so that their numbers stay as they were.
 */
export const INERT_MARKET: Pick<G2Patch, 'market' | 'keep'> = {
  market: {
    coin: '0',
    stock: { grain: '0', ore: '0', tools: '0', wood: '0' },
    target: { grain: '1', ore: '1', tools: '1', wood: '1' },
    price: { grain: '1000', ore: '1000', tools: '1000', wood: '1000' },
    priceMin: '1000',
    priceMax: '1000',
    bidPerMille: '1000',
  },
  keep: { grain: '1000', ore: '1000', tools: '1000', wood: '1000' },
};

/** Every person of the G2 map (3 settlements of 8), by settlement. */
const everyone = (k: number): string[] => Array.from({ length: 8 }, (_, i) => `n/${String(k)}/${String(i)}`);

/**
 * The world most rule tests use: the G2 map and seed (so the same terrain and
 * settlements), a short calendar (4 ticks a day, 2-day seasons, 3 seasons a
 * year, season 2 barren), small caps and yields, principals pA, pB, pC for
 * every person of s/0, s/1, s/2 (every NPC is "external", nobody thinks, and
 * only the tests move people), inert markets, no background population and no tax.
 */
export const T_PARAMS = g2With({
  ...INERT_MARKET,
  ...NO_M4,
  calendar: { ticksPerDay: '4', daysPerYear: '6', daysPerSeason: '2' },
  start: { grain: '2', coin: '10', toolsEvery: '2' },
  laws: {
    fieldCap: '6',
    fieldGrowth: '2',
    timberCap: '5',
    timberGrowth: '1',
    oreMin: '3',
    oreSpan: '2',
    yieldField: '4',
    yieldWood: '3',
    yieldOre: '2',
    toolBonus: '2',
    toolLife: '3',
    growingSeasons: ['0', '1'],
    hungerMax: '3',
    sightRadius: '6',
    ticksPerStep: '2',
    restTicks: '36',
    fatigueRecovery: '2',
    stepCost: '15',
  },
  principals: { pA: everyone(0), pB: everyone(1), pC: everyone(2) },
});

/**
 * T_PARAMS (everybody external, short days) with the G2 fixture's market and
 * keep (phase1-rules-m3 §2), except the stock, which stays at half the target
 * (grain 20, ore 5, tools 2, wood 10, as §2 printed it before the §11
 * calibration) so that the hand-worked trades and the first daily price rise
 * of the market tests keep their numbers. The market coin stays at the 200 of
 * g2-params-v7 (v8 has 2000, phase2-rules-m4 §2) for the same reason.
 */
export const M_PARAMS = g2With(
  { market: { ...G2_PARAMS.market, coin: '200', stock: { grain: '20', ore: '5', tools: '2', wood: '10' } }, keep: G2_PARAMS.keep },
  T_PARAMS,
);

// ---------------------------------------------------------------------------
// Payload builders for r3
// ---------------------------------------------------------------------------
export type G2OpJson =
  | OpJson
  | { kind: 'WORK'; site: string }
  | { kind: 'CRAFT'; recipe: string }
  | { kind: 'SELL' | 'BUY'; resource: string; qty: string }
  | { kind: 'SAY'; textB64: string }
  | { kind: 'ASSAY' }
  | { kind: 'EXPERIMENT'; method: string; inputs: { [material: string]: string } }
  | { kind: 'APPLY'; def: string };
export type G2StageJson = { after: string; ops: G2OpJson[] };
/** phase2-rules-m1 §4.1, §7. */
export type AttentionJson = { contract: string; daily: string; heard: string; hungerWake: string; org: string; orderDone: string; orderFailed: string; research: string; routineStopped: string };
export type RoutineJson = { plan: G2StageJson[]; maxRuns: string; untilTick: string; stopIfHungerAtLeast: string; everyTicks: string; stopAfterFailures: string };
export type ConfigJson = { schema: 'config-v1'; key: string; actor: string; attention?: AttentionJson; routine?: RoutineJson | null };
export type G2CommandJson = { schema: 'command-v1'; key: string; actor: string; expiresTick: string; plan: G2StageJson[] };

export const work = (site: string): G2OpJson => ({ kind: 'WORK', site });
export const craft = (recipe = 'tools'): G2OpJson => ({ kind: 'CRAFT', recipe });
export const sell = (resource: string, qty: string | number): G2OpJson => ({ kind: 'SELL', resource, qty: String(qty) });
export const buy = (resource: string, qty: string | number): G2OpJson => ({ kind: 'BUY', resource, qty: String(qty) });

/** ASSAY, EXPERIMENT and APPLY (phase3-rules-m3 §6). */
export const assayOp = (): G2OpJson => ({ kind: 'ASSAY' });
export const experimentOp = (method: string, inputs: { [material: string]: string | number }): G2OpJson => ({
  kind: 'EXPERIMENT',
  method,
  inputs: Object.fromEntries(Object.entries(inputs).map(([r, q]) => [r, String(q)])),
});
export const applyOp = (def: string): G2OpJson => ({ kind: 'APPLY', def });

/** The body ops of phase2-rules-m3 §3 and phase3-rules-m3 §6: MOVE, WORK, CRAFT, ASSAY, EXPERIMENT and APPLY. */
export const isBodyOp = (op: G2OpJson): boolean => ['MOVE', 'WORK', 'CRAFT', 'ASSAY', 'EXPERIMENT', 'APPLY'].includes(op.kind);

/**
 * Ops as an r14 plan (phase2-rules-m3 §3.4): a new stage for every body op but the first; other ops join the
 * current stage; a stage after a stage with a MOVE waits ticksPerStep ticks, any other stage 1.
 */
export function stagedPlan(ops: readonly G2OpJson[], ticksPerStep: bigint): G2StageJson[] {
  const plan: G2StageJson[] = [];
  for (const op of ops) {
    const current = plan.at(-1);
    if (current === undefined || (isBodyOp(op) && current.ops.some(isBodyOp))) {
      const after = current === undefined ? 0n : current.ops.some((o) => o.kind === 'MOVE') ? ticksPerStep : 1n;
      plan.push({ after: after.toString(), ops: [op] });
    } else current.ops.push(op);
  }
  return plan;
}
/** SAY of UTF-8 text (phase2-rules-m1 §6), Base64-encoded here with Node's encoder. */
export const say = (text: string): G2OpJson => ({ kind: 'SAY', textB64: Buffer.from(text, 'utf8').toString('base64') });
/** The default attention of phase2-rules-m1 §4.1, written out here. */
export const DEFAULT_ATTENTION_JSON: AttentionJson = { contract: 'notify', daily: 'low', heard: 'notify', hungerWake: '3', org: 'notify', orderDone: 'notify', orderFailed: 'wake', research: 'notify', routineStopped: 'wake' };
export const g2Stage = (after: string | number, ...ops: G2OpJson[]): G2StageJson => ({ after: String(after), ops });
export const g2Command = (key: string, actor: string, expiresTick: string | number, ...plan: G2StageJson[]): G2CommandJson => ({
  schema: 'command-v1',
  key,
  actor,
  expiresTick: String(expiresTick),
  plan,
});

// ---------------------------------------------------------------------------
// A driver with purity checks
// ---------------------------------------------------------------------------
export class G2World {
  readonly env: WorldEnv;
  readonly genesisState: WorldState;
  state: WorldState;
  readonly commits: CommitBundle[] = [];
  #key = 0;

  constructor(params: G2Params = T_PARAMS, seed: string = G2_SEED, registry: RuleRegistry = testRegistry()) {
    this.env = makeWorldEnv(seed, params, registry);
    const g = genesis(this.env);
    this.genesisState = g.state;
    this.state = g.state;
    this.commits.push(g.commit);
  }

  accept(as: string, payload: object | string): AcceptResult {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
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

  mustAccept(as: string, payload: object | string): PublicReceipt {
    const result = this.accept(as, payload);
    if (result.code !== 'ACCEPTED') throw new Error(`expected ACCEPTED, got ${JSON.stringify(result)}`);
    return result.receipt;
  }

  /**
   * Accept a command of `ops` for `actor` under a fresh key, staged as r14 demands (phase2-rules-m3 §3.4: one
   * body op per stage, after = ticksPerStep after a MOVE, else 1; see `stagedPlan`); returns the key. Its
   * expiresTick leaves room for the plan and for a first job that waits for the body (§3.3).
   */
  order(as: string, actor: string, ...ops: G2OpJson[]): string {
    const key = `t${String(++this.#key)}`;
    const t = BigInt(this.state.head().tick);
    const plan = stagedPlan(ops, BigInt((this.env.params as G2Params).laws.ticksPerStep));
    const span = plan.reduce((sum, st) => sum + BigInt(st.after), 0n);
    this.mustAccept(as, g2Command(key, actor, (t + 3n + span + BigInt((this.env.params as G2Params).laws.ticksPerStep)).toString(), ...plan));
    return key;
  }

  /** `order`, then tick until that order has ended; returns the key and the commits of those ticks. */
  run(as: string, actor: string, ...ops: G2OpJson[]): { readonly key: string; readonly commits: CommitBundle[] } {
    const key = this.order(as, actor, ...ops);
    const commits: CommitBundle[] = [];
    for (let i = 0; i < 100; i++) {
      commits.push(...this.tick());
      const o = this.outcome(as, key);
      if (!o.startsWith('pending') && !o.startsWith('waiting')) return { key, commits };
    }
    throw new Error(`order ${key} did not end`);
  }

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

  /** Tick until the clock reads `T`. */
  tickTo(T: number): CommitBundle[] {
    const now = Number(this.state.head().tick);
    if (T < now) throw new Error(`already at tick ${String(now)}`);
    return this.tick(T - now);
  }

  switchRules(digest: string): SwitchRulesResult {
    const result = switchRules(this.state, this.env, digest);
    if (result.code === 'RULES_SWITCHED') {
      this.state = result.state;
      this.commits.push(result.commit);
    }
    return result;
  }

  qty(actor: string, resource: string): string {
    return this.state.get('balance', [actor, resource])?.qty ?? '-';
  }

  site(key: string): { stock: string; asOfDay: string } | undefined {
    const row = this.state.get('site', key);
    return row === undefined ? undefined : { stock: row.stock, asOfDay: row.asOfDay };
  }

  vital(actor: string): { hunger: string; toolWear: string } | undefined {
    const row = this.state.get('vital', actor);
    return row === undefined ? undefined : { hunger: row.hunger, toolWear: row.toolWear };
  }

  fatigue(actor: string): string {
    return this.state.get('vital', actor)?.fatigue ?? '-';
  }

  position(actor: string): string {
    const b = this.state.get('body', actor);
    return b === undefined ? 'none' : `${b.x},${b.y}`;
  }

  /** The receipt status/reason of a key of `as`. */
  outcome(as: string, key: string): string {
    const order = this.state.rows('order').find((o) => o.issuer[0] === as && o.issuer[1] === key);
    return order === undefined ? 'none' : `${order.status}${order.reason === null ? '' : `:${order.reason}`}`;
  }
}

// ---------------------------------------------------------------------------
// Geography helpers (from the rows of a state)
// ---------------------------------------------------------------------------

/** The centre "x,y" of a settlement, from the settlement table (phase1-rules-m2 §3.1). */
export function centreOf(state: WorldState, settlementId: string): string {
  const row = state.get('settlement', settlementId);
  if (row === undefined) throw new Error(`no settlement ${settlementId}`);
  return `${row.x},${row.y}`;
}

/** The settlement centres of the G2 map (T_PARAMS shares the map and seed), in settlement order. */
export const G2_CENTRES: readonly string[] = (() => {
  const state = genesis(makeWorldEnv(G2_SEED, T_PARAMS, testRegistry())).state;
  return state.rows('settlement').map((r) => `${r.x},${r.y}`);
})();

/** A shortest 4-neighbour path over passable cells from `from` to `to` (both "x,y"), excluding `from`; null if none. */
export function pathTo(state: WorldState, from: string, to: string): string[] | null {
  const prev = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const at = queue.shift()!;
    if (at === to) break;
    const [x, y] = at.split(',').map(Number) as [number, number];
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const next = `${String(x + dx)},${String(y + dy)}`;
      if (prev.has(next)) continue;
      const cell = state.get('cell', next);
      if (cell === undefined || !cell.passable) continue;
      prev.set(next, at);
      queue.push(next);
    }
  }
  if (!prev.has(to)) return null;
  const path: string[] = [];
  for (let at: string | null = to; at !== null && at !== from; at = prev.get(at) ?? null) path.unshift(at);
  return path;
}

/** MOVE ops along a path. */
export function movesAlong(path: readonly string[]): G2OpJson[] {
  return path.map((key) => {
    const [x, y] = key.split(',') as [string, string];
    return { kind: 'MOVE', toX: x, toY: y };
  });
}

/** The site of `kind` of settlement `s/k` nearest (by path length) to its centre, with the path to it. */
export function nearestSite(state: WorldState, centre: string, settlement: string, kind: string): { key: string; path: string[] } {
  let best: { key: string; path: string[] } | null = null;
  for (const e of state.entries('site')) {
    if (e.row.kind !== kind || e.row.settlement !== settlement) continue;
    const key = `${e.row.x},${e.row.y}`;
    const path = pathTo(state, centre, key);
    if (path !== null && (best === null || path.length < best.path.length || (path.length === best.path.length && key < best.key))) best = { key, path };
  }
  if (best === null) throw new Error(`no reachable ${kind} in ${settlement}`);
  return best;
}

/** Walk `actor` (commanded by `as`) along `path`, at most 8 moves per one-stage command and one tick each. */
export function walk(w: G2World, as: string, actor: string, path: readonly string[]): void {
  for (let i = 0; i < path.length; i += 8) {
    const { key } = w.run(as, actor, ...movesAlong(path.slice(i, i + 8)));
    expect(w.outcome(as, key)).toBe('completed');
  }
}

// ---------------------------------------------------------------------------
// Independent g2 generator (phase1-rules-m1 §3), numbers and node:crypto only
// ---------------------------------------------------------------------------

/** draw64(seed, genDigest(g2), stream, entity, "0", "0") as a BigInt. */
export function indepDraw64(seed: string, stream: string, entity: string): bigint {
  return BigInt(`0x${indepH('draw-v1', seed, GEN_G2, stream, entity, '0', '0').slice(0, 16)}`);
}

export type IndepLayout = {
  /** Terrain initials by row (y), then column (x). */
  readonly rows: string[];
  /** Settlement centres in settlement order. */
  readonly centres: [number, number][];
};

/** Terrain letters and settlement centres, or the string "settlements" when placement fails. */
export function indepLayout(seed: string, params: G2Params): IndepLayout | 'settlements' {
  const W = Number(params.map.width);
  const Hh = Number(params.map.height);
  const L = Number(params.map.lattice);
  const nx = Math.floor((W - 1) / L) + 2;
  const ny = Math.floor((Hh - 1) / L) + 2;
  const grid = (stream: string): number[][] =>
    Array.from({ length: nx }, (_, i) => Array.from({ length: ny }, (_, j) => Number(indepDraw64(seed, stream, `${String(i)},${String(j)}`) % 1000n)));
  const E = grid('elev');
  const M = grid('moist');
  const at = (V: number[][], x: number, y: number): number => {
    const i = Math.floor(x / L);
    const j = Math.floor(y / L);
    const fx = x % L;
    const fy = y % L;
    const sum = (L - fx) * (L - fy) * V[i]![j]! + fx * (L - fy) * V[i + 1]![j]! + (L - fx) * fy * V[i]![j + 1]! + fx * fy * V[i + 1]![j + 1]!;
    return Math.floor(sum / (L * L));
  };
  const letter = (e: number, m: number): string => (e < 250 ? 'w' : e >= 800 ? 'm' : e >= 650 ? 'h' : m >= 550 ? 'f' : 'p');
  const rows: string[] = [];
  for (let y = 0; y < Hh; y++) {
    let line = '';
    for (let x = 0; x < W; x++) line += letter(at(E, x, y), at(M, x, y));
    rows.push(line);
  }
  const r = Number(params.settlements.radius);
  const spacing = Number(params.settlements.minSpacing);
  const count = Number(params.settlements.count);
  const candidates: { x: number; y: number; draw: bigint; c1: Buffer }[] = [];
  for (let y = r; y < Hh - r; y++) {
    for (let x = r; x < W - r; x++) {
      if (rows[y]![x] !== 'p') continue;
      const key = `${String(x)},${String(y)}`;
      candidates.push({ x, y, draw: indepDraw64(seed, 'settle', key), c1: Buffer.from(JSON.stringify(key), 'utf8') });
    }
  }
  candidates.sort((a, b) => (a.draw !== b.draw ? (a.draw < b.draw ? -1 : 1) : Buffer.compare(a.c1, b.c1)));
  const centres: [number, number][] = [];
  for (const c of candidates) {
    if (centres.length === count) break;
    if (centres.every(([x, y]) => Math.max(Math.abs(x - c.x), Math.abs(y - c.y)) >= spacing)) centres.push([c.x, c.y]);
  }
  return centres.length < count ? 'settlements' : { rows, centres };
}

/** The site rows an independent reading of §3.4 expects, keyed "x,y". */
export function indepSites(seed: string, params: G2Params, layout: IndepLayout): Map<string, Record<string, string>> {
  const r = Number(params.settlements.radius);
  const out = new Map<string, Record<string, string>>();
  layout.centres.forEach(([cx, cy], k) => {
    for (let y = cy - r; y <= cy + r; y++) {
      for (let x = cx - r; x <= cx + r; x++) {
        const t = layout.rows[y]![x]!;
        const key = `${String(x)},${String(y)}`;
        // g2 version 10 (phase3-rules-m3 §4.1): grade = draw64("grade", "x,y") mod 10
        const base = { x: String(x), y: String(y), settlement: `s/${String(k)}`, asOfDay: '0', grade: String(indepDraw64(seed, 'grade', key) % 10n) };
        if (t === 'p' && !(x === cx && y === cy)) out.set(key, { ...base, kind: 'field', stock: String(Math.floor(Number(params.laws.fieldCap) / 2)) });
        else if (t === 'f') out.set(key, { ...base, kind: 'woodlot', stock: params.laws.timberCap });
        else if (t === 'h') {
          const stock = BigInt(params.laws.oreMin) + (indepDraw64(seed, 'ore', key) % BigInt(params.laws.oreSpan));
          out.set(key, { ...base, kind: 'mine', stock: stock.toString() });
        }
      }
    }
  });
  return out;
}

/**
 * The laws of a g2 version 10 world (phase3-rules-m3 §4.2), read independently of src/: for every (method, kind of
 * place) in byte order, its row, or nothing. Small quantities, so plain numbers for the arithmetic; draws as BigInt.
 */
export function indepLaws(seed: string, params: G2Params): Map<string, { method: string; place: string; inputs: Record<string, string>; outputs: Record<string, string>; minGrade: string }> {
  const worth: Record<string, number> = { grain: 1, ore: 3, tools: 7, wood: 2 };
  const lawPerMille = Number(params.research.lawPerMille);
  const lossPerMille = Number(params.research.lawLossPerMille);
  const maxQty = Number(params.research.maxLawQty);
  const d = (stream: string, entity: string): bigint => indepDraw64(seed, stream, entity);
  const ceil = (a: number, b: number): number => Math.floor((a + b - 1) / b);
  const order = (stream: string, e: string, list: string[]): string[] =>
    list
      .map((r) => ({ r, v: d(stream, `${e},${r}`) }))
      .sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : a.r < b.r ? -1 : a.r > b.r ? 1 : 0))
      .map((x) => x.r);
  const out = new Map<string, { method: string; place: string; inputs: Record<string, string>; outputs: Record<string, string>; minGrade: string }>();
  for (const m of ['grind', 'heat', 'press', 'soak']) {
    for (const k of ['centre', 'field', 'mine', 'woodlot']) {
      const e = `${m},${k}`;
      if (Number(d('law', e) % 1000n) >= lawPerMille) continue;
      const o = order('law-out', e, ['grain', 'ore', 'tools', 'wood'])[0]!;
      let oq = 1 + Number(d('law-oq', e) % 2n);
      const loss = Number(d('law-loss', e) % BigInt(lossPerMille + 1));
      const cand = order('law-in', e, ['grain', 'ore', 'wood'].filter((r) => r !== o));
      const c = 1 + Number(d('law-n', e) % 2n);
      const split = 1 + Number(d('law-split', e) % 3n);
      let inputs: [string, number][];
      for (;;) {
        const W = ceil(worth[o]! * oq * (1000 + loss), 1000);
        if (c === 1) inputs = [[cand[0]!, ceil(W, worth[cand[0]!]!)]];
        else {
          const q1 = Math.max(1, ceil(ceil(W * split, 4), worth[cand[0]!]!));
          const rem = W - q1 * worth[cand[0]!]!;
          inputs = [
            [cand[0]!, q1],
            [cand[1]!, rem <= 0 ? 1 : Math.max(1, ceil(rem, worth[cand[1]!]!))],
          ];
        }
        if (inputs.every(([, q]) => q <= maxQty) || oq === 1) break;
        oq -= 1;
      }
      if (inputs.some(([, q]) => q > maxQty)) continue;
      out.set(e, {
        method: m,
        place: k,
        inputs: Object.fromEntries(inputs.map(([r, q]) => [r, String(q)])),
        outputs: { [o]: String(oq) },
        minGrade: k === 'centre' ? '0' : String(d('law-grade', e) % 10n),
      });
    }
  }
  return out;
}

/**
 * The world of the M3 cross-check scenario g2-belief (one settlement on a 10 x 10 map,
 * sight radius 1, n/0/1 internal, n/0/0 pA's), as committed with M3, in g2-params-v4
 * with no background population and no tax: the stale-belief reproduction of
 * phase1-rules-m3 §11.1 runs in it. Kept here so that the tests do not follow
 * later edits of fixtures/scenarios/g2-belief.json. The genDigest enters the map
 * draws, so every g2 version lays out M3's seed 0x8e differently; under g2 v10 (r14) seed
 * 0x05b is one of the first seeds (found once, by trying) on which the story plays
 * out again: n/0/1 works two cells from the centre, out of sight, when it plans to
 * sell its ore.
 * Since phase1-rules-m4 §8a a price below its target is held at what the market can
 * pay for its shortfall, so the market here has 30 coin and ore at its target (no
 * cap on ore): a principal's sale can then leave too little for the NPC's ore.
 */
export const BELIEF_SEED = '000000000000000000000000000000000000000000000000000000000000005b';
export const BELIEF_PARAMS: G2Params = g2With(
  {
    map: { width: '10', height: '10', lattice: '3' },
    calendar: { ticksPerDay: '2', daysPerYear: '4', daysPerSeason: '1' },
    settlements: { count: '1', radius: '2', minSpacing: '5' },
    npcsPerSettlement: '2',
    start: { grain: '8', coin: '0', toolsEvery: '1' },
    laws: {
      fieldCap: '0',
      fieldGrowth: '0',
      timberCap: '8',
      timberGrowth: '0',
      oreMin: '2',
      oreSpan: '1',
      yieldField: '2',
      yieldWood: '2',
      yieldOre: '1',
      toolBonus: '1',
      toolLife: '5',
      growingSeasons: ['0'],
      hungerMax: '5',
      sightRadius: '1',
      ticksPerStep: '1',
      restTicks: '6',
      fatigueRecovery: '1',
      stepCost: '15',
    },
    principals: { pA: ['n/0/0'] },
    limits: {
      maxStages: '8',
      maxOpsPerStage: '8',
      maxSpanTicks: '64',
      maxCommandBytes: '8192',
      rootBudget: '128',
      tickBudget: '128',
      maxLiveOrdersPerPrincipal: '16',
      maxAdmissionsPerPrincipalPerTick: '4',
    },
    market: {
      coin: '30',
      stock: { grain: '20', ore: '10', tools: '2', wood: '10' },
      target: { grain: '40', ore: '10', tools: '4', wood: '20' },
      // tools at 10 (bid 9 < 2 × 3 + 5): crafting to sell never pays here (phase2-rules-m4 §3, M < 1), so the
      // r14 additions leave this M3 story alone
      price: { grain: '2', ore: '6', tools: '10', wood: '4' },
      priceMin: '1',
      priceMax: '1000',
      bidPerMille: '900',
      maxTradeQty: '10',
    },
    // no coin reserve (phase2-rules-m4 §2): a trade may spend all of the NPC's coin, as before r14
    keep: { grain: '8', ore: '1', tools: '1', wood: '0', coin: '0' },
    ...NO_M4,
  },
  G2_PARAMS,
);
