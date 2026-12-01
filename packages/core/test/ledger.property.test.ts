// AC-15: random command/cancel/tick histories checked at every commit against an
// independent, deliberately trivial integer ledger written in this file.
//
// The model knows only (a) the genesis balances and positions, (b) the bodies of
// the commands this test itself submitted, and (c) which jobs a tick commit
// reports as `ok`. It applies the ops of exactly those stages with plain BigInt
// arithmetic, checking the laws (no overdraft, real recipient, adjacent passable
// cell) as it goes, and then requires the world rows to equal the ledger.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CommitBundle, Env, WorldState } from '../src/index.ts';
import { expectIndexesMatchRows, expectRootsConsistent, indepC1 } from './helpers.ts';
import type { CommandJson, OpJson, StageJson } from './helpers.ts';
import { drive, fcParams, scenarioArb } from './history.ts';
import type { Scenario, Step } from './history.ts';

const INT64_MAX = 2n ** 63n - 1n;

function modelCost(plan: readonly StageJson[], i: number): bigint {
  const n = plan.length;
  let c = 1 + plan[i]!.ops.length + (i < n - 1 ? 1 : 0);
  if (i === 0) c += plan.reduce((sum, s) => sum + s.ops.length, 0) + n;
  return BigInt(c);
}

class Ledger {
  readonly resource: string;
  readonly balances = new Map<string, bigint>();
  readonly positions = new Map<string, [bigint, bigint]>([
    ['A', [0n, 0n]],
    ['B', [1n, 0n]],
  ]);
  readonly cells = new Map<string, boolean>();
  readonly orders = new Map<string, { actor: string; plan: StageJson[] }>();
  readonly genesisTotal: bigint;
  acceptSeq = 0;
  deltaSeq = 0;

  constructor(env: Env, genesisState: WorldState) {
    this.resource = env.params.resource;
    for (const a of ['A', 'B', 'G'] as const) this.balances.set(a, BigInt(env.params.balances[a]));
    this.genesisTotal = this.total();
    for (const cell of genesisState.rows('cell')) this.cells.set(`${cell.x},${cell.y}`, cell.passable);
  }

  total(): bigint {
    let t = 0n;
    for (const q of this.balances.values()) t += q;
    return t;
  }

  /** Apply the ops of a stage the world reported as successful, checking each law. */
  apply(actor: string, ops: readonly OpJson[]): void {
    for (const op of ops) {
      if (op.kind === 'TRANSFER') {
        const qty = BigInt(op.qty);
        expect(op.resource, 'only the world resource can move').toBe(this.resource);
        expect(this.balances.has(op.to), 'recipient exists').toBe(true);
        expect(op.to, 'recipient differs from sender').not.toBe(actor);
        expect(qty > 0n).toBe(true);
        const from = this.balances.get(actor)!;
        const to = this.balances.get(op.to)!;
        expect(from >= qty, `overdraft of ${actor}: ${String(from)} < ${String(qty)}`).toBe(true);
        expect(to + qty <= INT64_MAX, 'receiver stays within int64').toBe(true);
        this.balances.set(actor, from - qty);
        this.balances.set(op.to, to + qty);
      } else {
        const pos = this.positions.get(actor);
        expect(pos, `${actor} has a body`).toBeDefined();
        const [x, y] = pos!;
        const tx = BigInt(op.toX);
        const ty = BigInt(op.toY);
        const dist = (tx > x ? tx - x : x - tx) + (ty > y ? ty - y : y - ty);
        expect(dist, 'manhattan distance 1').toBe(1n);
        expect(this.cells.get(`${op.toX},${op.toY}`), 'destination is a passable cell').toBe(true);
        this.positions.set(actor, [tx, ty]);
      }
    }
  }

  view(): { balances: Record<string, string>; positions: Record<string, string> } {
    return {
      balances: Object.fromEntries([...this.balances].map(([a, q]) => [a, q.toString()])),
      positions: Object.fromEntries([...this.positions].map(([a, [x, y]]) => [a, `${String(x)},${String(y)}`])),
    };
  }
}

function worldView(state: WorldState, resource: string): { balances: Record<string, string>; positions: Record<string, string> } {
  const balances: Record<string, string> = {};
  for (const row of state.rows('balance')) {
    expect(row.resource, 'no balance row of a foreign resource appears').toBe(resource);
    expect(row.qty).toMatch(/^(0|[1-9][0-9]*)$/); // never negative, canonical
    expect(BigInt(row.qty) <= INT64_MAX).toBe(true);
    balances[row.actorId] = row.qty;
  }
  const positions: Record<string, string> = {};
  for (const row of state.rows('body')) positions[row.actorId] = `${row.x},${row.y}`;
  return { balances, positions };
}

function checkStructure(state: WorldState, ledger: Ledger): void {
  const head = state.head();
  expect(head.lastAccept).toBe(String(ledger.acceptSeq));
  expect(head.lastDelta).toBe(String(ledger.deltaSeq));
  const jobs = state.rows('job');
  const pending = new Set(jobs.filter((j) => j.status === 'pending' && j.kind === 'stage').map((j) => j.jobId));
  const expectedPending = new Set<string>();
  for (const o of state.rows('order')) {
    const seq = o.orderId.slice(2);
    expect(o.deltaSeqs).toHaveLength(Number(o.pc));
    const pc = Number(o.pc);
    const n = Number(o.stageCount);
    if (o.status === 'pending') expect(pc).toBe(0);
    if (o.status === 'waiting') expect(pc > 0 && pc < n).toBe(true);
    if (o.status === 'completed') expect(pc).toBe(n);
    if (o.status === 'pending' || o.status === 'waiting') {
      expectedPending.add(`j/${seq}/${o.pc}`); // exactly one live job per live order
      expect(o.reason).toBeNull();
      expect(o.resultTick).toBeNull();
    } else {
      expect(o.resultTick).not.toBeNull();
    }
    // at most one job per (order, stage); a success per (order, pc) happens at most once
    const stages = jobs.filter((j) => j.kind === 'stage' && j.orderId === o.orderId).map((j) => j.stage);
    expect(new Set(stages).size).toBe(stages.length);
  }
  expect([...pending].sort()).toEqual([...expectedPending].sort());
}

function checkStep(step: Step, env: Env, ledger: Ledger): void {
  const resource = env.params.resource;
  const beforeRoots = { stateRoot: step.before.stateRoot, controlRoot: step.before.controlRoot };

  if (step.kind === 'accept') {
    if (step.code !== 'ACCEPTED') {
      // a rejected unit: no commit, the very same state
      expect(step.commit).toBeNull();
      expect(step.after).toBe(step.before);
    } else {
      const commit = step.commit!;
      ledger.acceptSeq += 1;
      const submitted = step.submission.body;
      if (typeof submitted !== 'string' && submitted.schema === 'command-v1') {
        const body: CommandJson = submitted;
        ledger.orders.set(`o/${String(ledger.acceptSeq)}`, { actor: body.actor, plan: body.plan });
      }
      // acceptance never touches state rows and never creates a delta
      expect(commit.record.kind).toBe('accept');
      expect(commit.deltas).toEqual([]);
      expect(commit.stateChanges).toEqual([]);
      expect(step.after.stateRoot).toBe(step.before.stateRoot);
      expect(commit.record.cutoff).toBe(String(ledger.acceptSeq));
    }
  } else if (step.kind === 'rules' || step.kind === 'decision') {
    // switchRules / adoptDecision: no tick, no state row, no delta, no acceptSeq — and nothing at all on rejection
    if (step.commit === null) {
      expect(step.after).toBe(step.before);
    } else {
      const commit = step.commit;
      expect(commit.record.kind).toBe(step.kind);
      expect(commit.deltas).toEqual([]);
      expect(commit.stateChanges).toEqual([]);
      expect(commit.record.executed).toEqual([]);
      expect(step.after.stateRoot).toBe(step.before.stateRoot);
      expect(commit.record.tickAfter).toBe(commit.record.tickBefore);
      expect(commit.record.cutoff).toBe(String(ledger.acceptSeq));
      expect(commit.record.control.map((ch) => ch.table)).toEqual([step.kind === 'rules' ? 'rules' : 'decision']);
      const { commitNo: _n, controlRoot: _c, logHead: _l, rules: _r, ...restBefore } = step.before.head();
      const { commitNo: _n2, controlRoot: _c2, logHead: _l2, rules: _r2, ...restAfter } = step.after.head();
      expect(restAfter).toEqual(restBefore);
    }
  } else {
    const commit: CommitBundle = step.commit;
    const T = commit.record.tickAfter;
    expect(BigInt(T)).toBe(BigInt(commit.record.tickBefore) + 1n);
    let spent = 0n;
    let deltaIndex = 0;
    commit.record.executed.forEach((entry, execIndex) => {
      const stageJob = /^j\/(\d+)\/(\d+)$/.exec(entry.jobId);
      if (stageJob === null) {
        expect(entry.jobId).toMatch(/^c\/\d+$/);
        spent += 1n;
        expect(['cancelled', 'already_terminal', 'not_available']).toContain(entry.outcome);
        expect(entry.deltaSeq).toBeNull();
        return;
      }
      const orderId = `o/${stageJob[1]!}`;
      const order = ledger.orders.get(orderId);
      expect(order, `executed job ${entry.jobId} belongs to a command this test submitted`).toBeDefined();
      const stageNo = Number(stageJob[2]);
      spent += modelCost(order!.plan, stageNo);
      if (entry.outcome !== 'ok') {
        expect(['failed', 'expired']).toContain(entry.outcome);
        expect(entry.deltaSeq).toBeNull();
        expect(entry.reason).not.toBeNull();
        return;
      }
      // a successful unit: exactly one delta, with the submitted ops, whose changes equal the ledger movement
      const before = ledger.view();
      ledger.apply(order!.actor, order!.plan[stageNo]!.ops);
      const after = ledger.view();
      ledger.deltaSeq += 1;
      const delta = commit.deltas[deltaIndex++]!;
      expect(entry.deltaSeq).toBe(String(ledger.deltaSeq));
      expect(delta).toMatchObject({
        deltaSeq: String(ledger.deltaSeq),
        tick: T,
        execIndex: String(execIndex),
        class: 'V',
        cause: { jobId: entry.jobId, orderId, stage: stageJob[2]! },
        rng: [],
      });
      expect(delta.ops).toEqual(order!.plan[stageNo]!.ops);
      const expectedChanges = [
        ...['A', 'B', 'G']
          .filter((a) => before.balances[a] !== after.balances[a])
          .map((a) => ({
            table: 'balance',
            key: [a, resource],
            before: { actorId: a, resource, qty: before.balances[a] },
            after: { actorId: a, resource, qty: after.balances[a] },
          })),
        ...['A', 'B']
          .filter((a) => before.positions[a] !== after.positions[a])
          .map((a) => ({ table: 'body', key: a, x: after.positions[a]!.split(',')[0], y: after.positions[a]!.split(',')[1] })),
      ];
      expect(delta.changes).toHaveLength(expectedChanges.length);
      delta.changes.forEach((ch, i) => {
        const want = expectedChanges[i]!;
        expect(ch.table).toBe(want.table);
        expect(ch.key).toEqual(want.key);
        if ('before' in want) {
          expect(ch.before).toEqual(want.before);
          expect(ch.after).toEqual(want.after);
        } else {
          expect(ch.after).toMatchObject({ x: want.x, y: want.y });
        }
      });
    });
    expect(deltaIndex).toBe(commit.deltas.length);
    expect(spent <= BigInt(env.params.limits.tickBudget), 'tick budget respected').toBe(true);
    if (commit.deltas.length === 0) {
      // nothing succeeded: every world row of the state domain is identical
      expect(step.after.stateRoot).toBe(step.before.stateRoot);
      expect(commit.stateChanges).toEqual([]);
    }
  }

  // --- at every commit (and after every rejection) ---
  const world = worldView(step.after, resource);
  expect(world).toEqual(ledger.view()); // rows equal the independent ledger
  expect(Object.keys(world.balances).sort()).toEqual(['A', 'B', 'G']);
  expect(ledger.total(), 'model total is conserved').toBe(ledger.genesisTotal);
  expect(
    Object.values(world.balances).reduce((sum, q) => sum + BigInt(q), 0n),
    'world total equals the genesis total',
  ).toBe(ledger.genesisTotal);
  // actors and terrain never change in Phase 0
  expect(step.after.tableHash('actor')).toBe(step.before.tableHash('actor'));
  expect(step.after.tableHash('cell')).toBe(step.before.tableHash('cell'));
  checkStructure(step.after, ledger);
  // incremental hash tree == from-scratch recomputation, for the new state and (purity) still for the old one
  // (a rejection returns the very same state object, already checked above, so there is nothing new to hash)
  if (step.after !== step.before) {
    expect(step.after.recomputeRoots()).toEqual({ stateRoot: step.after.stateRoot, controlRoot: step.after.controlRoot });
    expect(step.before.recomputeRoots()).toEqual(beforeRoots);
  }
  // derived indexes (pending jobs, live orders, admissions) equal the rows: rebuilt by the state itself
  // and recomputed independently from a row scan; the previous state's indexes are untouched
  expectIndexesMatchRows(step.after);
  step.before.assertIndexesConsistent();
}

function runAgainstLedger(scenario: Scenario): void {
  let ledger: Ledger | undefined;
  const result = drive(scenario, (step, env) => {
    ledger ??= new Ledger(env, step.before);
    checkStep(step, env, ledger);
  });
  expectRootsConsistent(result.state);
}

describe('AC-15: world rows equal an independent integer ledger at every commit', () => {
  it('property: random commands, cancels, duplicates and ticks', () => {
    fc.assert(fc.property(scenarioArb, runAgainstLedger), fcParams(150));
  });

  it('property: histories are deterministic — the same inputs give the same commit chain', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const a = drive(scenario);
        const b = drive(JSON.parse(JSON.stringify(scenario)) as Scenario);
        expect(b.commits.map((c) => c.hash)).toEqual(a.commits.map((c) => c.hash));
        expect(indepC1(b.state.dump())).toBe(indepC1(a.state.dump()));
      }),
      fcParams(50),
    );
  });

  it('the generator reaches the interesting outcomes (guards against a vacuous property)', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        drive(scenario, (step) => {
          if (step.kind !== 'tick') seen.add(`${step.kind}:${step.code}`);
          else {
            if (step.commit.record.executed.length === 0) seen.add('tick:empty');
            for (const e of step.commit.record.executed) seen.add(`exec:${e.outcome}:${e.reason ?? '-'}`);
            const pendingDue = step.after.rows('job').some((j) => j.status === 'pending' && BigInt(j.dueTick) <= BigInt(step.after.head().tick));
            if (pendingDue) seen.add('tick:deferred');
          }
        });
      }),
      { numRuns: 400, seed: 20261130 },
    );
    for (const outcome of [
      'accept:ACCEPTED',
      'accept:DUPLICATE',
      'accept:KEY_REUSED',
      'accept:BUSY',
      'accept:INVALID_DECLARATION',
      'accept:NOT_AVAILABLE',
      'tick:empty',
      'tick:deferred',
      'exec:ok:-',
      'exec:failed:INSUFFICIENT',
      'exec:failed:NOT_AVAILABLE',
      'exec:expired:EXPIRED',
      'exec:cancelled:-',
      'exec:already_terminal:-',
      'rules:RULES_SWITCHED',
      'rules:NO_CHANGE',
      'rules:NOT_QUIESCENT',
      'rules:UNSUPPORTED_VERSION',
      'rules:INVALID_DECLARATION',
      'decision:ADOPTED',
      'decision:INVALID_DECLARATION',
      'decision:NOT_AVAILABLE',
      'decision:DECISION_MISMATCH',
      'decision:DUPLICATE',
      'decision:NOT_ADOPTABLE',
      'decision:EXPIRED',
    ]) {
      expect(seen, `generator never produced ${outcome}`).toContain(outcome);
    }
  });
});
