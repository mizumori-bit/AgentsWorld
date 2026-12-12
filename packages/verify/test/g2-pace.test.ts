// Replay and Verify of r10 histories (phase2-rules-m3): the pace of the bodies, the fatigue ceiling and the
// routine accounting are rules, so Verify re-executes them and catches a forged history that breaks them —
// a second MOVE of a body in one tick, a WORK by an exhausted body, a readyTick that was not advanced, a
// routine whose failed run was not counted — even when every root, digest and hash is consistent.
import { describe, expect, it, vi } from 'vitest';
import { testRegistry } from '../../core/src/index.ts';
import type { WorldState } from '../../core/src/index.ts';
import { G2World, G2_CENTRES, T_PARAMS, g2Command, g2Stage, g2With, nearestSite } from '../../core/test/g2-helpers.ts';
import type { G2OpJson } from '../../core/test/g2-helpers.ts';
import { indepC1 } from '../../core/test/helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

vi.setConfig({ testTimeout: 600_000 });

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what?: string; table?: string; key?: unknown }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

const sortChanges = (changes: LooseChange[]): void => {
  changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : indepC1(a.key) > indepC1(b.key) ? 1 : 0));
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const CENTRE0 = G2_CENTRES[0]!;
const [CX, CY] = CENTRE0.split(',') as [string, string];
const move = (x: string, y: string): G2OpJson => ({ kind: 'MOVE', toX: x, toY: y });

/** A world that records the state after every commit. */
function recorded(params = T_PARAMS): { w: G2World; states: WorldState[]; step: (f: () => unknown) => void } {
  const w = new G2World(params);
  const states: WorldState[] = [w.state];
  const step = (f: () => unknown): void => {
    const n = w.commits.length;
    f();
    for (let i = n; i < w.commits.length; i++) states.push(w.state);
  };
  return { w, states, step };
}

/**
 * Forge commit \`index\` of a world: the failed stage job \`jobId\` succeeds instead with \`changes\` (its delta),
 * the order completes; deltaSeq numbering, the order, the job and the counters follow. Replay will accept it.
 */
function succeedInstead(w: G2World, states: WorldState[], index: number, jobId: string, ops: G2OpJson[], changes: LooseChange[]): ReturnType<typeof historyOf> {
  const c: LooseCommit = loose(w.commits[index]!);
  const base = states[index - 1]!;
  const at = c.record.executed.findIndex((e) => e.jobId === jobId);
  expect(at).toBeGreaterThanOrEqual(0);
  const deltaSeq = (BigInt(base.get('counters', 'counters')!.deltaSeq) + BigInt(c.deltas.length) + 1n).toString();
  c.record.executed[at] = { jobId, outcome: 'ok', reason: null, deltaSeq };
  c.deltas.push({
    deltaSeq,
    tick: c.record.tickAfter,
    execIndex: String(at),
    class: 'V',
    cause: { jobId, orderId: w.state.get('job', jobId)!.orderId, stage: '0' },
    rules: c.record.rules,
    ops: ops,
    changes,
    rng: [],
  });
  for (const ch of c.record.control) {
    if (ch.table === 'order' && ch.key === w.state.get('job', jobId)!.orderId) Object.assign(ch.after!, { status: 'completed', reason: null, pc: '1', deltaSeqs: [deltaSeq] });
    if (ch.table === 'job' && ch.key === jobId) Object.assign(ch.after!, { outcome: 'ok' });
    if (ch.table === 'counters') Object.assign(ch.after!, { deltaSeq });
  }
  const forged = forgeOn(base, c);
  return historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
}

describe('pace and fatigue forgeries (phase2-rules-m3 §3, §4)', () => {
  it('a body that moves twice in one tick (the PACE failure turned into a step): replay accepts it, verify does not', () => {
    const { w, states, step } = recorded();
    const field = nearestSite(w.state, CENTRE0, 's/0', 'field');
    const [fx, fy] = field.key.split(',') as [string, string];
    step(() => w.order('pA', 'n/0/0', move(fx, fy)));
    step(() => w.order('pA', 'n/0/0', move(CX, CY)));
    step(() => w.tick()); // T = 1: the first steps onto the field, the second fails PACE
    const index = w.commits.length - 1;
    expect(w.commits[index]!.record.executed.map((e) => e.reason)).toEqual([null, 'PACE']);
    const moved = w.state.get('body', 'n/0/0')!;
    const h = succeedInstead(w, states, index, 'j/2/0', [move(CX, CY)], [
      { table: 'body', key: 'n/0/0', before: clone(moved), after: { ...clone(moved), x: CX, y: CY, readyTick: '3' } },
    ]);
    expect(replay(h, { resume: true }).state.get('body', 'n/0/0')).toMatchObject({ x: CX, y: CY });
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true });
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index) });
  });

  it('a step that leaves readyTick behind (the body could step again at once): replay accepts it, verify does not', () => {
    const { w, states, step } = recorded();
    const field = nearestSite(w.state, CENTRE0, 's/0', 'field');
    const [fx, fy] = field.key.split(',') as [string, string];
    step(() => w.order('pA', 'n/0/0', move(fx, fy)));
    step(() => w.tick());
    const index = w.commits.length - 1;
    const c = loose(w.commits[index]!);
    const body = c.deltas[0]!.changes.find((ch) => ch.table === 'body')!;
    expect(body.after).toMatchObject({ readyTick: '3' });
    (body.after as { readyTick: string }).readyTick = '1';
    const forged = forgeOn(states[index - 1]!, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('body', 'n/0/0')!.readyTick).toBe('1');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'delta', table: 'body', key: 'n/0/0' });
  });

  it('a WORK by an exhausted body (the EXHAUSTED failure turned into work): replay accepts it, verify does not', () => {
    // fatigueMax 1, a step a tick: n/0/1 steps onto the field at 1, works at 2 (fatigue 1), is EXHAUSTED at 3
    const { w, states, step } = recorded(g2With({ laws: { fatigueMax: '1', ticksPerStep: '1' } }, T_PARAMS));
    const field = nearestSite(w.state, CENTRE0, 's/0', 'field');
    const [fx, fy] = field.key.split(',') as [string, string];
    step(() => w.order('pA', 'n/0/1', move(fx, fy)));
    step(() => w.tick());
    step(() => w.mustAccept('pA', g2Command('w1', 'n/0/1', 20, g2Stage(0, { kind: 'WORK', site: field.key }))));
    step(() => w.tick());
    step(() => w.mustAccept('pA', g2Command('w2', 'n/0/1', 20, g2Stage(0, { kind: 'WORK', site: field.key }))));
    step(() => w.tick());
    expect([w.outcome('pA', 'w1'), w.outcome('pA', 'w2')]).toEqual(['completed', 'failed:EXHAUSTED']);
    const index = w.commits.length - 1;
    const before = states[index - 1]!;
    const jobId = w.state.rows('job').find((j) => j.issuer[1] === 'w2')!.jobId;
    const vital = before.get('vital', 'n/0/1')!;
    const body = before.get('body', 'n/0/1')!;
    // the forged work tires the body once more and moves its pace on, as a WORK does
    const h = succeedInstead(w, states, index, jobId, [{ kind: 'WORK', site: field.key }], [
      { table: 'body', key: 'n/0/1', before: clone(body), after: { ...clone(body), readyTick: '4' } },
      { table: 'vital', key: 'n/0/1', before: clone(vital), after: { ...clone(vital), fatigue: '2' } },
    ]);
    expect(replay(h, { resume: true }).state.get('vital', 'n/0/1')!.fatigue).toBe('2');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index) });
  });
});

describe('routine accounting forgeries (phase2-rules-m3 §5)', () => {
  it('a failed run that was not counted (failures kept at 0): replay accepts it, verify does not', () => {
    const { w, states, step } = recorded();
    step(() =>
      w.mustAccept('pA', {
        schema: 'config-v1',
        key: 'g1',
        actor: 'n/0/0',
        routine: { plan: [g2Stage(0, { kind: 'WORK', site: '0,0' })], maxRuns: '9', untilTick: '40', stopIfHungerAtLeast: '9', everyTicks: '1', stopAfterFailures: '2' },
      }),
    );
    step(() => w.tick()); // T = 1: r/1
    step(() => w.tick()); // T = 2: r/1 fails NOT_AVAILABLE; the phase counts failures 1 and makes r/2
    const index = w.commits.length - 1;
    expect(w.state.get('muse', 'n/0/0')!.routine).toMatchObject({ failures: '1', runs: '2' });
    const c = loose(w.commits[index]!);
    const muse = c.record.control.find((ch) => ch.table === 'muse' && ch.key === 'n/0/0')!;
    (muse.after as { routine: { failures: string } }).routine.failures = '0';
    const forged = forgeOn(states[index - 1]!, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('muse', 'n/0/0')!.routine!.failures).toBe('0');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'muse', key: 'n/0/0' });
  });

  it('a routine order made inside everyTicks: replay accepts it, verify does not', () => {
    const { w, states, step } = recorded();
    step(() =>
      w.mustAccept('pA', {
        schema: 'config-v1',
        key: 'g1',
        actor: 'n/0/0',
        routine: { plan: [g2Stage(0, { kind: 'SAY', textB64: 'aGk=' })], maxRuns: '9', untilTick: '40', stopIfHungerAtLeast: '9', everyTicks: '5', stopAfterFailures: '2' },
      }),
    );
    step(() => w.tick()); // T = 1: r/1
    step(() => w.tick()); // T = 2: r/1 completes; everyTicks 5: nothing until T = 6
    const index = w.commits.length - 1;
    expect(w.state.get('order', 'r/2/n/0/0')).toBeUndefined();
    const c = loose(w.commits[index]!);
    const base = states[index - 1]!;
    const routine = clone(w.state.get('muse', 'n/0/0')!.routine!);
    const counters = c.record.control.find((ch) => ch.table === 'counters')!;
    const enqueueSeq = (BigInt((counters.after as { enqueueSeq: string }).enqueueSeq) + 1n).toString();
    (counters.after as { enqueueSeq: string }).enqueueSeq = enqueueSeq;
    const orderId = 'r/2/n/0/0';
    const issuer = ['sys/routine', 'n/0/0'];
    c.record.control.push(
      { table: 'order', key: orderId, before: null, after: { orderId, issuer, actorId: 'n/0/0', plan: routine.plan, pc: '0', stageCount: '1', status: 'pending', reason: null, expiresTick: '7', budgetUsed: '0', resultTick: null, deltaSeqs: [] } },
      { table: 'job', key: `${orderId}/0`, before: null, after: { jobId: `${orderId}/0`, kind: 'stage', orderId, stage: '0', issuer, dueTick: '3', enqueueSeq, status: 'pending', outcome: null } },
    );
    const muse = c.record.control.find((ch) => ch.table === 'muse' && ch.key === 'n/0/0')!;
    (muse.after as { routine: object }).routine = { ...routine, runs: '2', lastRunTick: '2', lastOrder: orderId };
    sortChanges(c.record.control);
    const forged = forgeOn(base, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('order', orderId)?.status).toBe('pending');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control' });
  });
});
