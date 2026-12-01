import { describe, expect, it } from 'vitest';
import { g1Cell, publicReceiptOf as receiptOf } from '../src/index.ts';
import type { CommitBundle, WorldState } from '../src/index.ts';
import {
  G1_PARAMS,
  K1,
  World,
  cancel,
  command,
  expectRootsConsistent,
  indepC1,
  indepRowHash,
  move,
  paramsWith,
  stage,
  transfer,
} from './helpers.ts';

const seedOf = (n: number): string => n.toString(16).padStart(64, '0');

/** First seed (by counter) for which cell (x,1) has the wanted passability. */
function seedWhere(x: bigint, passable: boolean): string {
  for (let n = 0; n < 256; n++) if (g1Cell(seedOf(n), x, 1n).passable === passable) return seedOf(n);
  throw new Error('no seed found');
}

const stateRows = (s: WorldState): string => indepC1(s.dump().state);

/** A failed/expired unit: terminal order, done job, no delta, no state change, no child job. */
function expectUnitRejected(
  w: World,
  commit: CommitBundle,
  before: WorldState,
  orderId: string,
  jobId: string,
  outcome: 'failed' | 'expired',
  reason: string,
): void {
  expect(commit.record.executed).toContainEqual({ jobId, outcome, reason, deltaSeq: null });
  expect(commit.deltas.filter((d) => d.cause.orderId === orderId)).toEqual([]);
  const order = w.order(orderId);
  const orderBefore = before.get('order', orderId)!;
  expect(order).toMatchObject({ status: outcome, reason, resultTick: w.tickNo, pc: orderBefore.pc, deltaSeqs: orderBefore.deltaSeqs });
  expect(w.job(jobId)).toMatchObject({ status: 'done', outcome });
  expect(w.state.rows('job').filter((j) => j.orderId === orderId && j.status === 'pending')).toEqual([]);
}

describe('AC-02: MOVE', () => {
  it('an adjacent move updates the position; co-location is allowed', () => {
    const w = new World();
    w.mustAccept('pA', command('m1', 'A', 9, stage(0, move(1, 0)))); // B stands on (1,0)
    const [c] = w.tick();
    expect(w.position('A')).toBe('1,0');
    expect(w.position('B')).toBe('1,0');
    expect(c!.deltas).toHaveLength(1);
    expect(c!.deltas[0]).toMatchObject({
      class: 'V',
      ops: [{ kind: 'MOVE', toX: '1', toY: '0' }],
      changes: [
        {
          table: 'body',
          key: 'A',
          beforeHash: indepRowHash('body', 'A', { actorId: 'A', x: '0', y: '0', born: '0', end: '1000' }),
          after: { actorId: 'A', x: '1', y: '0', born: '0', end: '1000' },
        },
      ],
    });
    expect(w.order('o/1')).toMatchObject({ status: 'completed', pc: '1' });
    expectRootsConsistent(w.state);
  });

  it('several moves in one stage are applied in order; a round trip yields a delta with no net change', () => {
    const w = new World();
    w.mustAccept('pA', command('m', 'A', 9, stage(0, move(1, 0), move(2, 0))));
    w.mustAccept('pB', command('m', 'B', 9, stage(0, move(2, 0), move(1, 0))));
    const [c] = w.tick();
    expect(w.position('A')).toBe('2,0');
    expect(w.position('B')).toBe('1,0');
    expect(c!.record.executed.map((e) => e.outcome)).toEqual(['ok', 'ok']);
    expect(c!.deltas).toHaveLength(2);
    expect(c!.deltas[0]!.changes).toHaveLength(1); // one element per row: first before, final after
    expect(c!.deltas[0]!.changes[0]).toMatchObject({ beforeHash: indepRowHash('body', 'A', { actorId: 'A', x: '0', y: '0', born: '0', end: '1000' }), after: { x: '2', y: '0' } });
    expect(c!.deltas[1]!.changes).toEqual([]); // B went out and back: before == after is not listed
    expect(c!.deltas[1]!.ops).toHaveLength(2);
    expect(w.state.head().lastDelta).toBe('2');
  });

  it('a wall rejects the move; the same move succeeds where the cell is passable', () => {
    const blocked = new World(G1_PARAMS, seedWhere(0n, false));
    expect(blocked.state.get('cell', '0,1')).toEqual({ x: '0', y: '1', passable: false });
    blocked.mustAccept('pA', command('m', 'A', 9, stage(0, move(0, 1))));
    const before = blocked.state;
    const [c] = blocked.tick();
    expectUnitRejected(blocked, c!, before, 'o/1', 'j/1/0', 'failed', 'NOT_AVAILABLE');
    expect(blocked.position('A')).toBe('0,0');
    expect(stateRows(blocked.state)).toBe(stateRows(before));

    const open = new World(G1_PARAMS, seedWhere(0n, true));
    open.mustAccept('pA', command('m', 'A', 9, stage(0, move(0, 1))));
    open.tick();
    expect(open.position('A')).toBe('0,1');
  });

  it.each([
    ['out of bounds (negative x)', move(-1, 0)],
    ['out of bounds (negative y)', move(0, -1)],
    ['distance 2 along a row', move(2, 0)],
    ['diagonal (distance 2)', move(1, 1)],
    ['staying in place (distance 0)', move(0, 0)],
    ['far away, int64 boundary', move('9223372036854775807', '-9223372036854775808')],
  ])('rejects: %s', (_name, op) => {
    const w = new World();
    w.mustAccept('pA', command('m', 'A', 9, stage(0, op)));
    const before = w.state;
    const [c] = w.tick();
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/0', 'failed', 'NOT_AVAILABLE');
    expect(stateRows(w.state)).toBe(stateRows(before));
    expect(w.state.head().lastDelta).toBe('0');
  });

  it('rejects leaving the grid on the far side (cell does not exist)', () => {
    const w = new World(G1_PARAMS, seedWhere(2n, true));
    w.mustAccept('pA', command('m', 'A', 20, stage(0, move(1, 0), move(2, 0), move(3, 0))));
    w.mustAccept('pB', command('m', 'B', 20, stage(0, move(2, 0), move(2, 1), move(2, 2))));
    const before = w.state;
    const [c] = w.tick();
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/0', 'failed', 'NOT_AVAILABLE');
    expectUnitRejected(w, c!, before, 'o/2', 'j/2/0', 'failed', 'NOT_AVAILABLE');
    expect(w.position('A')).toBe('0,0'); // the two legal steps before the illegal one are not kept
    expect(w.position('B')).toBe('1,0');
  });

  it('MOVE by the organisation G is rejected (no move capability, no body); G can still receive', () => {
    const w = new World(paramsWith({ principals: { pA: ['A'], pB: ['B'], pG: ['G'] } }));
    w.mustAccept('pG', command('m', 'G', 9, stage(0, move(0, 0))));
    w.mustAccept('pA', command('t', 'A', 9, stage(0, transfer('G', 4))));
    const before = w.state;
    const [c] = w.tick();
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/0', 'failed', 'NOT_AVAILABLE');
    expect(w.state.get('body', 'G')).toBeUndefined();
    expect(w.abg()).toBe('6/0/4');
    // G acting through its own principal can transfer
    w.mustAccept('pG', command('t', 'G', 9, stage(0, transfer('B', 1))));
    w.tick();
    expect(w.abg()).toBe('6/1/3');
  });

  it('MOVE at T == body.end is rejected; at T == end - 1 it succeeds (lifespan end is exclusive)', () => {
    const dying = new World(paramsWith({ lifespanEnd: '1' }));
    dying.mustAccept('pA', command('m', 'A', 9, stage(0, move(1, 0))));
    const before = dying.state;
    const [c] = dying.tick(); // T = 1 = body.end
    expectUnitRejected(dying, c!, before, 'o/1', 'j/1/0', 'failed', 'NOT_AVAILABLE');
    expect(dying.position('A')).toBe('0,0');

    const alive = new World(paramsWith({ lifespanEnd: '2' }));
    alive.mustAccept('pA', command('m', 'A', 9, stage(0, move(1, 0)), stage(1, move(0, 0))));
    alive.tick(); // T = 1 < 2
    expect(alive.position('A')).toBe('1,0');
    const mid = alive.state;
    const [c2] = alive.tick(); // T = 2 = body.end: the scheduled stage fails, the earlier move stays
    expectUnitRejected(alive, c2!, mid, 'o/1', 'j/1/1', 'failed', 'NOT_AVAILABLE');
    expect(alive.position('A')).toBe('1,0');
    expect(alive.order('o/1')).toMatchObject({ pc: '1', deltaSeqs: ['1'] });
  });

  it('a person past the lifespan end cannot transfer either; an organisation has no such limit', () => {
    const w = new World(paramsWith({ lifespanEnd: '1', balances: { G: '5' }, principals: { pA: ['A'], pG: ['G'] } }));
    w.mustAccept('pA', command('t', 'A', 9, stage(0, transfer('G', 1))));
    w.mustAccept('pG', command('t', 'G', 9, stage(0, transfer('A', 2))));
    w.tick();
    expect(w.order('o/1')).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
    expect(w.order('o/2').status).toBe('completed');
    expect(w.abg()).toBe('12/0/3');
  });

  it('input that would extend a lifespan or name another mover is rejected by the schema', () => {
    const w = new World();
    const bodies = [
      command('x', 'A', 9, stage(0, { kind: 'EXTEND_LIFE', ticks: '10' } as never)),
      command('x', 'A', 9, stage(0, { kind: 'MOVE', toX: '1', toY: '0', end: '2000' } as never)),
      command('x', 'A', 9, stage(0, { kind: 'MOVE', toX: '1', toY: '0', actor: 'B' } as never)),
      command('x', 'A', 9, stage(0, { kind: 'MOVE', toX: '1', toY: '0', tick: '0' } as never)),
      command('x', 'A', 9, stage(0, { kind: 'move', toX: '1', toY: '0' } as never)),
    ];
    for (const body of bodies) expect(w.accept('pA', body).code).toBe('INVALID_DECLARATION');
    expect(w.commits).toHaveLength(1);
  });
});

describe('AC-06: whole-plan validation', () => {
  it('two TRANSFERs of 6 in one stage: rejected before the first transfer', () => {
    const w = new World();
    w.mustAccept('pA', command('two', 'A', 9, stage(0, transfer('B', 6), transfer('G', 6))));
    const before = w.state;
    const [c] = w.tick();
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/0', 'failed', 'INSUFFICIENT');
    expect(w.abg()).toBe('10/0/0');
    expect(stateRows(w.state)).toBe(stateRows(before));
    expect(w.state.stateRoot).toBe(before.stateRoot);
    expect(c!.deltas).toEqual([]);
    expect(c!.stateChanges).toEqual([]);
    expect(w.order('o/1')).toMatchObject({ pc: '0', budgetUsed: '6', deltaSeqs: [] }); // the attempt still cost budget: 1+2+0+2+1
    expect(w.state.size('job')).toBe(1); // no child job
    expect(w.state.head().lastDelta).toBe('0');
  });

  it('split over two stages: the whole order fails at the first stage, before any transfer', () => {
    const w = new World();
    w.mustAccept('pA', command('split', 'A', 9, stage(0, transfer('B', 6)), stage(1, transfer('G', 6))));
    const before = w.state;
    const [c] = w.tick();
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/0', 'failed', 'INSUFFICIENT');
    expect(w.abg()).toBe('10/0/0');
    expect(stateRows(w.state)).toBe(stateRows(before));
    expect(c!.deltas).toEqual([]);
    expect(w.order('o/1')).toMatchObject({ pc: '0', deltaSeqs: [] });
    expect(w.state.size('job')).toBe(1); // stage 1 was never scheduled
    w.tick(3);
    expect(w.abg()).toBe('10/0/0');
  });

  it('the simulation does not assume income that is not yet settled', () => {
    // A sends 10 away in stage 0 and wants to send 1 more in stage 1; B's refund is a separate order.
    const w = new World(paramsWith({ balances: { B: '5' } }));
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('G', 10)), stage(2, transfer('G', 1))));
    w.mustAccept('pB', command('b', 'B', 9, stage(0, transfer('A', 5))));
    w.tick();
    expect(w.order('o/1')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT' });
    expect(w.order('o/2').status).toBe('completed');
    expect(w.abg()).toBe('15/0/0');
  });

  it('exactly sufficient funds across stages pass; funds are not locked for later stages', () => {
    const w = new World();
    w.mustAccept('pA', command('ok', 'A', 9, stage(0, transfer('B', 6)), stage(1, transfer('G', 4))));
    w.tick(2);
    expect(w.abg()).toBe('0/6/4');
    expect(w.order('o/1').status).toBe('completed');
  });

  it('simulation checks every op kind: an illegal MOVE in a later stage rejects the whole order', () => {
    const w = new World();
    w.mustAccept('pA', command('mix', 'A', 9, stage(0, transfer('B', 1)), stage(1, move(2, 0))));
    const before = w.state;
    const [c] = w.tick();
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/0', 'failed', 'NOT_AVAILABLE');
    expect(w.abg()).toBe('10/0/0');
  });

  it('runtime TRANSFER failures: unknown recipient, self transfer, unknown resource, receiver overflow', () => {
    const max = '9223372036854775807';
    // Params cap the total at 2^63-1 (profile §4.1), and transfers conserve it, so a credit can never
    // overflow in a generated world. The overflow rule is therefore exercised on a test-only edited state.
    expect(() => new World(paramsWith({ balances: { A: '10', B: max, G: '0' } }))).toThrow(/sum of balances/);
    const w = new World(paramsWith({ balances: { A: '10', B: '0', G: '0' }, principals: { pA: ['A'], pB: ['B'], pG: ['G'] }, limits: { maxAdmissionsPerPrincipalPerTick: '8' } }));
    const edit = w.state.edit();
    edit.put('balance', ['B', 'grain'], { actorId: 'B', resource: 'grain', qty: max });
    w.state = edit.build();
    w.mustAccept('pA', command('unknown', 'A', 9, stage(0, transfer('Z', 1))));
    w.mustAccept('pA', command('self', 'A', 9, stage(0, transfer('A', 1))));
    w.mustAccept('pA', command('gold', 'A', 9, stage(0, transfer('B', 1, 'gold'))));
    w.mustAccept('pA', command('overflow', 'A', 9, stage(0, transfer('B', 1))));
    w.mustAccept('pA', command('toomuch', 'A', 9, stage(0, transfer('G', 11))));
    const before = w.state;
    const [c] = w.tick();
    expect(c!.record.executed.map((e) => [e.outcome, e.reason])).toEqual([
      ['failed', 'NOT_AVAILABLE'],
      ['failed', 'NOT_AVAILABLE'],
      ['failed', 'INSUFFICIENT'],
      ['failed', 'NOT_AVAILABLE'],
      ['failed', 'INSUFFICIENT'],
    ]);
    expect(stateRows(w.state)).toBe(stateRows(before));
    expect(c!.deltas).toEqual([]);
    // the receiver at the int64 maximum can still pay out, after which it can receive again
    w.mustAccept('pB', command('pay', 'B', 9, stage(0, transfer('G', 1))));
    w.mustAccept('pA', command('again', 'A', 9, stage(0, transfer('B', 1))));
    w.tick();
    expect(w.abg()).toBe(`9/${max}/1`);
  });

  it('grammar violations are rejected before acceptance with no state change', () => {
    const w = new World();
    const snapshot = indepC1(w.state.dump());
    const bodies: object[] = [
      command('u', 'A', 9, stage(0, { kind: 'BURN', resource: 'grain', qty: '1' } as never)), // unknown op kind
      command('u', 'A', 9, stage(0, { kind: 'SCHEDULE', after: '1' } as never)), // SCHEDULE is implicit, not an op
      command('o', 'A', 9, stage(0, transfer('B', '9223372036854775808'))), // int64 overflow
      command('o', 'A', 9, stage(0, transfer('B', '99999999999999999999999999999999'))),
      command('n', 'A', 9, stage(0, transfer('B', '-1'))), // negative
      command('n', 'A', 9, stage(0, transfer('B', '-0'))),
      command('z', 'A', 9, stage(0, transfer('B', '0'))),
      command('d', 'A', 9, stage(0, transfer('B', '1.5'))),
      command('p', 'A', 9, stage(0, transfer('B', '03'))),
      { ...command('r', 'A', 9, stage(0, transfer('B', 1))), plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to: 'B', resource: 'grain', qty: '1' }], then: { ref: 'plan' } }] },
    ];
    for (const body of bodies) {
      const result = w.accept('pA', body);
      expect(result.code).toBe('INVALID_DECLARATION');
    }
    expect(w.accept('pA', '{"schema":"command-v1","key":"q","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":1}]}]}').code).toBe('INVALID_DECLARATION');
    expect(indepC1(w.state.dump())).toBe(snapshot);
    expect(w.state).toBe(w.genesisState);
    expect(w.state.head()).toMatchObject({ commitNo: '0', lastAccept: '0', enqueueSeq: '0' });
    expect(w.commits).toHaveLength(1);
  });
});

describe('AC-07: tick budget and deferral', () => {
  const params = paramsWith({ balances: { A: '10', B: '10', G: '0' }, limits: { tickBudget: '12' } });
  const twoStage = (key: string, actor: string, to: string): object =>
    command(key, actor, 20, stage(0, transfer(to, 1)), stage(1, transfer(to, 1)));

  it('the first order (cost 7) runs; the second (cost 7) is deferred untouched and runs first next tick', () => {
    const w = new World(params);
    w.mustAccept('pA', twoStage('a', 'A', 'G'));
    w.mustAccept('pB', twoStage('b', 'B', 'G'));
    const before = w.state;
    const [c1] = w.tick();
    expect(c1!.record.executed).toEqual([{ jobId: 'j/1/0', outcome: 'ok', reason: null, deltaSeq: '1' }]);
    expect(w.abg()).toBe('9/10/1');
    // the deferred unit: order row, job row and its balance are exactly as before the tick
    expect(w.order('o/2')).toEqual(before.get('order', 'o/2'));
    expect(w.job('j/2/0')).toEqual(before.get('job', 'j/2/0'));
    expect(w.order('o/2')).toMatchObject({ pc: '0', status: 'pending', budgetUsed: '0', deltaSeqs: [] });
    expect(w.job('j/2/0')).toMatchObject({ dueTick: '1', enqueueSeq: '2', status: 'pending' });
    expect(c1!.record.control.map((ch) => [ch.table, ch.key])).toEqual([
      ['clock', 'clock'],
      ['counters', 'counters'],
      ['job', 'j/1/0'],
      ['job', 'j/1/1'],
      ['order', 'o/1'],
    ]);
    expect(receiptOf(w.state, 'pB', 'b')).toMatchObject({ status: 'deferred', pc: '0', reason: null });
    expect(receiptOf(w.state, 'pA', 'a')).toMatchObject({ status: 'waiting', pc: '1' });

    // next tick: the deferred job (due 1) goes before the continuation of the first order (due 2)
    const [c2] = w.tick();
    expect(c2!.record.executed).toEqual([
      { jobId: 'j/2/0', outcome: 'ok', reason: null, deltaSeq: '2' },
      { jobId: 'j/1/1', outcome: 'ok', reason: null, deltaSeq: '3' },
    ]);
    expect(w.abg()).toBe('8/9/3');
    expect(w.order('o/2')).toMatchObject({ pc: '1', status: 'waiting', budgetUsed: '7' });
    expect(w.order('o/1')).toMatchObject({ pc: '2', status: 'completed', budgetUsed: '9' });
    expect(receiptOf(w.state, 'pB', 'b')?.status).toBe('waiting');
    // each stage scheduled at most one child
    expect(w.state.rows('job').map((j) => j.jobId)).toEqual(['j/1/0', 'j/1/1', 'j/2/0', 'j/2/1']);
    w.tick();
    expect(w.abg()).toBe('8/8/4');
    expect(w.pendingJobs()).toEqual([]);
    expectRootsConsistent(w.state);
  });

  it('acceptance order decides who is deferred', () => {
    const w = new World(params);
    w.mustAccept('pB', twoStage('b', 'B', 'G'));
    w.mustAccept('pA', twoStage('a', 'A', 'G'));
    const [c] = w.tick();
    expect(c!.record.executed.map((e) => e.jobId)).toEqual(['j/1/0']);
    expect(w.abg()).toBe('10/9/1');
    expect(receiptOf(w.state, 'pA', 'a')?.status).toBe('deferred');
  });

  it('a deferred job blocks everything behind it, even units that would fit', () => {
    const w = new World(params);
    w.mustAccept('pA', twoStage('a', 'A', 'G')); // cost 7
    w.mustAccept('pB', twoStage('b', 'B', 'G')); // cost 7 → does not fit in the remaining 5
    w.mustAccept('pA', command('small', 'A', 20, stage(0, transfer('G', 1)))); // cost 4 → would fit, but is behind
    w.mustAccept('pA', cancel('c', 'a')); // cost 1 → also behind
    const before = w.state;
    const [c] = w.tick();
    expect(c!.record.executed.map((e) => e.jobId)).toEqual(['j/1/0']);
    for (const id of ['j/2/0', 'j/3/0', 'c/4']) expect(w.job(id)).toEqual(before.get('job', id));
    expect(receiptOf(w.state, 'pA', 'small')?.status).toBe('deferred');
    expect(receiptOf(w.state, 'pA', 'c')).toMatchObject({ kind: 'cancel', status: 'deferred', outcome: null });
    const [c2] = w.tick(); // 7 (j/2/0) + 4 (j/3/0) + 1 (c/4) = 12: exactly the budget; j/1/1 (cost 2) waits
    expect(c2!.record.executed.map((e) => [e.jobId, e.outcome])).toEqual([
      ['j/2/0', 'ok'],
      ['j/3/0', 'ok'],
      ['c/4', 'cancelled'],
    ]);
    expect(w.job('j/1/1')).toMatchObject({ status: 'cancelled', outcome: null });
    expect(w.order('o/1')).toMatchObject({ status: 'cancelled', pc: '1' });
  });

  it('continuation jobs are deferred by the same rule and keep their due tick and sequence', () => {
    // stage 0: 1 op, stage 1: 4 ops → cost(0) = 1+1+1+5+2 = 10, cost(1) = 1+4 = 5
    const heavy = (key: string, actor: string, after: number): object =>
      command(key, actor, 30, stage(0, transfer('G', 1)), stage(after, transfer('G', 1), transfer('G', 1), transfer('G', 1), transfer('G', 1)));
    const w = new World(params);
    w.mustAccept('pA', heavy('a1', 'A', 2)); // o/1: continuation due 3
    w.tick(); // tick 1: o/1 stage 0
    w.mustAccept('pB', heavy('b1', 'B', 2)); // o/2, eligible 2
    w.mustAccept('pA', heavy('a2', 'A', 2)); // o/3, eligible 2
    w.tick(); // tick 2: o/2 stage 0 (10); o/3 stage 0 deferred
    expect(w.order('o/3')).toMatchObject({ status: 'pending', pc: '0' });
    const before = w.state;
    const [c3] = w.tick(); // tick 3: j/3/0 (due 2) costs 10; j/1/1 (due 3, cost 5) does not fit in 2
    expect(c3!.record.executed.map((e) => e.jobId)).toEqual(['j/3/0']);
    expect(w.job('j/1/1')).toEqual(before.get('job', 'j/1/1'));
    expect(w.order('o/1')).toEqual(before.get('order', 'o/1'));
    expect(w.order('o/1')).toMatchObject({ status: 'waiting', pc: '1', budgetUsed: '10', deltaSeqs: ['1'] });
    expect(w.job('j/1/1')).toMatchObject({ dueTick: '3', enqueueSeq: '2', status: 'pending' });
    expect(receiptOf(w.state, 'pA', 'a1')).toMatchObject({ status: 'deferred', pc: '1' });
    const [c4] = w.tick(); // tick 4: j/1/1 (due 3) first, then j/2/1 (due 4)
    expect(c4!.record.executed.map((e) => e.jobId)).toEqual(['j/1/1', 'j/2/1']);
    expect(w.order('o/1')).toMatchObject({ status: 'completed', budgetUsed: '15' });
    w.tick();
    expect(w.abg()).toBe('0/5/15');
    expect(w.pendingJobs()).toEqual([]);
  });

  it('an order whose first stage alone exceeds tickBudget is rejected before acceptance', () => {
    const w = new World(params);
    // 3 stages x 2 ops: cost(0) = 1 + 2 + 1 + 6 + 3 = 13 > 12
    const big = command('big', 'A', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(1, transfer('G', 1), transfer('G', 1)), stage(1, transfer('G', 1), transfer('G', 1)));
    expect(w.accept('pA', big).code).toBe('INVALID_DECLARATION');
    expect(w.state).toBe(w.genesisState);
    // cost(0) = 1 + 2 + 1 + 5 + 3 = 12 fits exactly
    const fits = command('fits', 'A', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(1, transfer('G', 1), transfer('G', 1)), stage(1, transfer('G', 1)));
    expect(w.accept('pA', fits).code).toBe('ACCEPTED');
    const [c] = w.tick();
    expect(c!.record.executed).toHaveLength(1);
    expect(w.order('o/1').budgetUsed).toBe('12');
  });

  it('failed attempts consume tick budget; a tick with everything deferred still commits', () => {
    const w = new World(paramsWith({ limits: { tickBudget: '7' } }));
    w.mustAccept('pA', command('fail', 'A', 20, stage(0, transfer('B', 99)))); // cost 4, INSUFFICIENT
    w.mustAccept('pA', command('next', 'A', 20, stage(0, transfer('B', 1)))); // cost 4 > remaining 3
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([{ jobId: 'j/1/0', outcome: 'failed', reason: 'INSUFFICIENT', deltaSeq: null }]);
    expect(receiptOf(w.state, 'pA', 'next')?.status).toBe('deferred');
    expect(w.order('o/1').budgetUsed).toBe('4');
    w.tick();
    expect(w.abg()).toBe('9/1/0');
  });
});

describe('AC-13: cancel, expiry and later-stage failure', () => {
  it('cancel before the next stage executes: only the unexecuted part stops; past spending and delta stay', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.tick(); // tick 1: stage 0 → 7/3/0
    const receipt = w.mustAccept('pA', cancel('c1', 'k1'));
    expect(receipt).toMatchObject({ kind: 'cancel', status: 'accepted', targetKey: 'k1', outcome: null, eligibleTick: '2' });
    const [c] = w.tick(); // tick 2: the cancel job
    expect(c!.record.executed).toEqual([{ jobId: 'c/2', outcome: 'cancelled', reason: null, deltaSeq: null }]);
    expect(c!.deltas).toEqual([]);
    expect(w.order('o/1')).toMatchObject({ status: 'cancelled', reason: 'CANCELLED', resultTick: '2', pc: '1', deltaSeqs: ['1'] });
    expect(w.job('j/1/1')).toMatchObject({ status: 'cancelled', outcome: null, dueTick: '5' });
    expect(w.job('c/2')).toMatchObject({ status: 'done', outcome: 'cancelled' });
    expect(receiptOf(w.state, 'pA', 'c1')).toMatchObject({ status: 'completed', outcome: 'cancelled' });
    expect(receiptOf(w.state, 'pA', 'k1')).toMatchObject({ status: 'cancelled', reason: 'CANCELLED', pc: '1', deltaCount: '1' });
    const [, , c5] = w.tick(3); // tick 5 arrives: nothing runs
    expect(c5!.record.executed).toEqual([]);
    expect(w.abg()).toBe('7/3/0');
    expect(w.state.head().lastDelta).toBe('1');
    expect(w.pendingJobs()).toEqual([]);
  });

  it('a cancel accepted in the same tick as its order runs after stage 0 and stops the rest', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.mustAccept('pA', cancel('c1', 'k1'));
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([
      { jobId: 'j/1/0', outcome: 'ok', reason: null, deltaSeq: '1' },
      { jobId: 'c/2', outcome: 'cancelled', reason: null, deltaSeq: null },
    ]);
    expect(w.abg()).toBe('7/3/0');
    expect(w.job('j/1/1')).toMatchObject({ status: 'cancelled', outcome: null });
    expect(w.order('o/1')).toMatchObject({ status: 'cancelled', pc: '1' });
    w.tick(5);
    expect(w.abg()).toBe('7/3/0');
  });

  it('a stage job cancelled earlier in the same tick is not executed and not listed', () => {
    const w = new World();
    w.mustAccept('pA', command('a', 'A', 20, stage(0, transfer('B', 1)), stage(1, transfer('B', 1))));
    w.tick(); // tick 1: stage 0; j/1/1 due 2 (enqueueSeq 2)
    w.mustAccept('pA', cancel('c', 'a')); // c/2 due 2 (enqueueSeq 3) → ordered after j/1/1
    const [c] = w.tick();
    expect(c!.record.executed.map((e) => [e.jobId, e.outcome])).toEqual([
      ['j/1/1', 'ok'],
      ['c/2', 'already_terminal'],
    ]);
    // the reverse order: the cancel is enqueued before the continuation becomes due
    const v = new World();
    v.mustAccept('pA', command('a', 'A', 20, stage(0, transfer('B', 1)), stage(3, transfer('B', 1))));
    v.tick(); // j/1/1 due 4
    v.tick(2); // tick 3
    v.mustAccept('pA', cancel('c', 'a')); // due 4, enqueueSeq 3 > 2 → still after j/1/1
    const [c4] = v.tick();
    expect(c4!.record.executed.map((e) => [e.jobId, e.outcome])).toEqual([
      ['j/1/1', 'ok'],
      ['c/2', 'already_terminal'],
    ]);
    // a deferred cancel (due earlier) does precede a later continuation
    const d = new World(paramsWith({ balances: { B: '10' }, limits: { tickBudget: '9' } }));
    d.mustAccept('pA', command('a', 'A', 20, stage(0, transfer('G', 1)), stage(2, transfer('G', 1)))); // o/1, cost 7 then 2
    d.tick(); // tick 1: o/1 stage 0; j/1/1 due 3 (seq 2)
    d.mustAccept('pB', command('b', 'B', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(5, transfer('G', 1)))); // cost 1+2+1+3+2 = 9: the whole budget
    d.mustAccept('pA', cancel('c', 'a')); // c/3, due 2, seq 4
    const [d2] = d.tick(); // tick 2: j/2/0 uses all 9 → c/3 deferred
    expect(d2!.record.executed.map((e) => e.jobId)).toEqual(['j/2/0']);
    const [d3] = d.tick(); // tick 3: c/3 (due 2) precedes j/1/1 (due 3) → the stage job is cancelled, not run
    expect(d3!.record.executed).toEqual([{ jobId: 'c/3', outcome: 'cancelled', reason: null, deltaSeq: null }]);
    expect(d.job('j/1/1')).toMatchObject({ status: 'cancelled', outcome: null });
    expect(d.order('o/1')).toMatchObject({ status: 'cancelled', pc: '1', budgetUsed: '7' });
    expect(d.abg()).toBe('9/8/3');
  });

  it('a cancel of an order that already ended (completed, failed, cancelled) is NOT_AVAILABLE at acceptance', () => {
    const w = new World();
    w.mustAccept('pA', command('one', 'A', 9, stage(0, transfer('B', 2))));
    w.mustAccept('pA', command('bad', 'A', 9, stage(0, transfer('B', 99))));
    w.tick();
    expect([w.order('o/1').status, w.order('o/2').status]).toEqual(['completed', 'failed']);
    const missing = w.accept('pA', cancel('c0', 'nope'));
    expect(missing.code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', cancel('c1', 'one'))).toEqual(missing); // indistinguishable from "no such command"
    expect(w.accept('pA', cancel('c2', 'bad'))).toEqual(missing);
    w.mustAccept('pA', K1);
    w.mustAccept('pA', cancel('c3', 'k1'));
    w.tick(); // k1 stage 0 runs, then c3 stops it
    expect(w.order('o/3').status).toBe('cancelled');
    expect(w.accept('pA', cancel('c4', 'k1'))).toEqual(missing);
    expect(w.state.head().lastAccept).toBe('4'); // none of the refused cancels took a sequence number
  });

  it('already_terminal remains possible: the order ends between the cancel\'s acceptance and its execution', () => {
    // same tick: a single-stage command runs before its cancel (profile §12, 取消は対象の stage 0 より先に走れない)
    const w = new World();
    w.mustAccept('pA', command('one', 'A', 9, stage(0, transfer('B', 2))));
    w.mustAccept('pA', cancel('c1', 'one')); // the order is still pending: accepted
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([
      { jobId: 'j/1/0', outcome: 'ok', reason: null, deltaSeq: '1' },
      { jobId: 'c/2', outcome: 'already_terminal', reason: null, deltaSeq: null },
    ]);
    expect(w.order('o/1')).toMatchObject({ status: 'completed', pc: '1' });
    expect(w.abg()).toBe('8/2/0');
    expect(receiptOf(w.state, 'pA', 'c1')).toMatchObject({ status: 'completed', outcome: 'already_terminal' });
    // deferral: the cancel is held back by the tick budget while its order completes; it runs later and finds it terminal
    const d = new World(paramsWith({ limits: { tickBudget: '4' } }));
    d.mustAccept('pA', command('one', 'A', 9, stage(0, transfer('B', 2)))); // cost 4: the whole budget
    d.mustAccept('pA', cancel('c1', 'one'));
    d.tick();
    expect(d.order('o/1').status).toBe('completed');
    expect(receiptOf(d.state, 'pA', 'c1')).toMatchObject({ status: 'deferred', outcome: null });
    const [d2] = d.tick();
    expect(d2!.record.executed).toEqual([{ jobId: 'c/2', outcome: 'already_terminal', reason: null, deltaSeq: null }]);
  });

  it('cancel re-send is DUPLICATE; the cancel is applied once', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.tick();
    const first = w.mustAccept('pA', cancel('c1', 'k1'));
    const again = w.accept('pA', cancel('c1', 'k1'));
    expect(again).toEqual({ code: 'DUPLICATE', receipt: first });
    expect(w.accept('pA', cancel('c1', 'k2')).code).toBe('KEY_REUSED');
    expect(w.state.rows('job').filter((j) => j.kind === 'cancel')).toHaveLength(1);
    w.tick();
    const after = w.accept('pA', cancel('c1', 'k1'));
    expect(after).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'completed', outcome: 'cancelled' } });
    expect(w.state.rows('job').filter((j) => j.kind === 'cancel')).toHaveLength(1);
    // a second cancel under a new key: while the first is pending it is refused, and so it is once the order is cancelled
    expect(w.accept('pA', cancel('c2', 'k1')).code).toBe('NOT_AVAILABLE');
    const v = new World();
    v.mustAccept('pA', K1);
    v.tick();
    v.mustAccept('pA', cancel('c1', 'k1'));
    expect(v.accept('pA', cancel('c2', 'k1')).code).toBe('NOT_AVAILABLE'); // a cancel is already pending for it
    expect(v.state.rows('job').filter((j) => j.kind === 'cancel')).toHaveLength(1);
  });

  it('expiry is exclusive: a unit deferred until T == expiresTick expires; one tick earlier it runs', () => {
    // budget 12: the first order costs 1+2+1+3+2 = 9, leaving 3 < 4 for the single-stage order behind it
    const params = paramsWith({ balances: { B: '10' }, limits: { tickBudget: '12' } });
    const blocker = command('blk', 'B', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(3, transfer('G', 1)));
    const run = (expiresTick: number): World => {
      const w = new World(params);
      w.mustAccept('pB', blocker);
      w.mustAccept('pA', command('late', 'A', expiresTick, stage(0, transfer('G', 4))));
      w.tick();
      expect(receiptOf(w.state, 'pA', 'late')?.status).toBe('deferred');
      expect(w.abg()).toBe('10/8/2');
      return w;
    };

    const expired = run(2);
    const before = expired.state;
    const [c] = expired.tick(); // T = 2 == expiresTick
    expect(c!.record.executed).toEqual([{ jobId: 'j/2/0', outcome: 'expired', reason: 'EXPIRED', deltaSeq: null }]);
    expect(expired.order('o/2')).toMatchObject({ status: 'expired', reason: 'EXPIRED', resultTick: '2', pc: '0', budgetUsed: '4', deltaSeqs: [] });
    expect(expired.job('j/2/0')).toMatchObject({ status: 'done', outcome: 'expired' });
    expect(stateRows(expired.state)).toBe(stateRows(before));
    expect(receiptOf(expired.state, 'pA', 'late')).toMatchObject({ status: 'expired', reason: 'EXPIRED', resultTick: '2' });
    expect(expired.accept('pA', command('late', 'A', 2, stage(0, transfer('G', 4))))).toMatchObject({
      code: 'DUPLICATE',
      receipt: { status: 'expired' },
    });

    const inTime = run(3);
    inTime.tick(); // T = 2 < 3
    expect(inTime.order('o/2')).toMatchObject({ status: 'completed', resultTick: '2' });
    expect(inTime.abg()).toBe('6/8/6');
  });

  it('a waiting order expires when deferral pushes its continuation to expiresTick; earlier spending stays', () => {
    const params = paramsWith({ balances: { B: '10' }, limits: { tickBudget: '9' } });
    const w = new World(params);
    // o/1: cost(0) = 7, continuation (cost 2) due at 3, expires at 4
    w.mustAccept('pA', command('a', 'A', 4, stage(0, transfer('G', 1)), stage(2, transfer('G', 1))));
    w.tick(); // tick 1
    w.tick(); // tick 2
    // o/2 from pB: cost(0) = 1+2+1+4+2 = 10 > 9 is too big; use cost 8: 1+2+1+3+... → 2 ops then 1 op: 1+2+1+3+2 = 9
    w.mustAccept('pB', command('b', 'B', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(9, transfer('G', 1))));
    // tick 3: due = j/1/1 (due 3, seq 2), j/2/0 (due 3, seq 3). j/1/1 runs first — so block it with an earlier deferred job instead
    const [c3] = w.tick();
    expect(c3!.record.executed.map((e) => e.jobId)).toEqual(['j/1/1']);
    expect(w.order('o/1').status).toBe('completed');

    // the blocked variant: the blocker is accepted first and deferred, so it precedes the continuation
    const v = new World(params);
    v.mustAccept('pA', command('a', 'A', 4, stage(0, transfer('G', 1)), stage(2, transfer('G', 1)))); // o/1 cost 7
    v.mustAccept('pB', command('b1', 'B', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(9, transfer('G', 1)))); // o/2 cost 9
    v.mustAccept('pB', command('b2', 'B', 20, stage(0, transfer('G', 1), transfer('G', 1)), stage(9, transfer('G', 1)))); // o/3 cost 9
    v.tick(); // tick 1: o/1 stage 0 (7); o/2 deferred
    v.tick(); // tick 2: o/2 stage 0 (9); o/3 deferred
    expect(v.order('o/1')).toMatchObject({ status: 'waiting', pc: '1' });
    const [v3] = v.tick(); // tick 3: o/3 stage 0 (9, due 1) → j/1/1 (due 3, cost 2) deferred
    expect(v3!.record.executed.map((e) => e.jobId)).toEqual(['j/3/0']);
    expect(receiptOf(v.state, 'pA', 'a')?.status).toBe('deferred');
    const before = v.state;
    const [v4] = v.tick(); // tick 4 == expiresTick → expired
    expect(v4!.record.executed).toEqual([{ jobId: 'j/1/1', outcome: 'expired', reason: 'EXPIRED', deltaSeq: null }]);
    expect(v.order('o/1')).toMatchObject({ status: 'expired', reason: 'EXPIRED', resultTick: '4', pc: '1', deltaSeqs: ['1'], budgetUsed: '9' });
    expect(stateRows(v.state)).toBe(stateRows(before));
    expect(v.state.get('balance', ['A', 'grain'])?.qty).toBe('9'); // the first transfer is kept
  });

  it('later-stage failure after the resources were spent elsewhere: atomic failure, earlier delta kept', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.tick(); // 7/3/0, stage 1 (2 to G) due at 5
    w.mustAccept('pA', command('drain', 'A', 9, stage(0, transfer('B', 7))));
    w.tick(); // tick 2: 0/10/0
    expect(w.abg()).toBe('0/10/0');
    w.tick(2);
    const before = w.state;
    const [c] = w.tick(); // tick 5
    expectUnitRejected(w, c!, before, 'o/1', 'j/1/1', 'failed', 'INSUFFICIENT');
    expect(w.order('o/1')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', pc: '1', deltaSeqs: ['1'], budgetUsed: '9', resultTick: '5' });
    expect(w.abg()).toBe('0/10/0');
    expect(stateRows(w.state)).toBe(stateRows(before));
    expect(w.state.head().lastDelta).toBe('2'); // k1 stage 0 and the drain; nothing for the failed stage
    expect(receiptOf(w.state, 'pA', 'k1')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', deltaCount: '1' });
  });

  it('machine authority lapsing before a later stage: NOT_AVAILABLE, untilTick exclusive', () => {
    const lapse = (untilTick: string): World => {
      const w = new World();
      w.mustAccept('pA', K1);
      w.tick();
      const d = w.state.edit();
      d.put('authority', ['pA', 'A'], { ...w.state.get('authority', ['pA', 'A'])!, untilTick, revision: '1' });
      w.state = d.build(); // test-only edit: Phase 0 has no transition that changes authority rows
      w.tick(3);
      return w;
    };
    const revoked = lapse('5');
    const before = revoked.state;
    const [c] = revoked.tick(); // T = 5 == untilTick
    expectUnitRejected(revoked, c!, before, 'o/1', 'j/1/1', 'failed', 'NOT_AVAILABLE');
    expect(revoked.abg()).toBe('7/3/0');
    expect(revoked.order('o/1')).toMatchObject({ pc: '1', deltaSeqs: ['1'] });

    const stillValid = lapse('6');
    stillValid.tick(); // T = 5 < 6
    expect(stillValid.abg()).toBe('5/3/2');
    expect(stillValid.order('o/1').status).toBe('completed');
  });

  it('a cancel whose authority lapsed before it runs: not_available, the order continues', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.mustAccept('pA', cancel('c1', 'k1'));
    const d = w.state.edit();
    d.put('authority', ['pA', 'A'], { principalId: 'pA', actorId: 'A', ops: ['command'], fromTick: '0', untilTick: null, revision: '1' });
    w.state = d.build();
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([
      { jobId: 'j/1/0', outcome: 'ok', reason: null, deltaSeq: '1' },
      { jobId: 'c/2', outcome: 'not_available', reason: null, deltaSeq: null },
    ]);
    expect(w.order('o/1').status).toBe('waiting');
    expect(receiptOf(w.state, 'pA', 'c1')).toMatchObject({ status: 'completed', outcome: 'not_available' });
    w.tick(4);
    expect(w.abg()).toBe('5/3/2');
  });

  it('the world never waits: ticks advance with pending, deferred and cancelled work present', () => {
    const w = new World();
    w.mustAccept('pA', K1);
    w.tick(20);
    expect(w.tickNo).toBe('20');
    expect(w.commits).toHaveLength(22);
  });
});
