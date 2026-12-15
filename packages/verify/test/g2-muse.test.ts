// Replay and Verify of histories with external bodies (phase2-rules-m1): incarnate
// commits, experience rows, config-v1 applications, SAY and routine orders replay
// like any other commit, and Verify re-executes them — an incarnate commit through
// the incarnate transition — so an experience item that did not happen (a forged
// "heard"), a deleted experience row, a routine order made while its body had a
// live order and an incarnation that skips the population decrement are caught
// even when every root, hash and digest is consistent.
import { describe, expect, it, vi } from 'vitest';
import { RULES_R14V2_DIGEST, incarnate, testRegistry } from '../../core/src/index.ts';
import type { ExpRow, WorldState } from '../../core/src/index.ts';
import { G2World, T_PARAMS, g2Command, g2Stage, g2With } from '../../core/test/g2-helpers.ts';
import type { G2OpJson } from '../../core/test/g2-helpers.ts';
import { indepC1 } from '../../core/test/helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

vi.setConfig({ testTimeout: 600_000 });

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what: string; table?: string; key?: unknown }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

const SAY_HI: G2OpJson = { kind: 'SAY', textB64: Buffer.from('hi', 'utf8').toString('base64') };
const sortChanges = (changes: LooseChange[]): void => {
  changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : indepC1(a.key) > indepC1(b.key) ? 1 : 0));
};

// T_PARAMS (everybody external, short days) with a background population to incarnate from
const w = new G2World(g2With({ population: { start: '3', grainPerMille: '0', workPerMille: '0', birthPerMille: '0' } }, T_PARAMS));
const states: WorldState[] = [w.state];
const record = (): void => void states.push(w.state);
const inc = incarnate(w.state, w.env, 'pM', 's/0');
if (inc.code !== 'INCARNATED') throw new Error(inc.code);
w.state = inc.state;
w.commits.push(inc.commit);
record(); // commit 1: the incarnation of m/1
w.mustAccept('pM', { schema: 'config-v1', key: 'g1', actor: 'm/1', routine: { plan: [g2Stage(0, SAY_HI)], maxRuns: '3', untilTick: '40', stopIfHungerAtLeast: '9', everyTicks: '1', stopAfterFailures: '3' } });
record(); // commit 2: m/1's routine
w.mustAccept('pA', g2Command('k1', 'n/0/0', 20, g2Stage(0, SAY_HI), g2Stage(3, SAY_HI)));
record(); // commit 3: n/0/0 speaks at 1 and 4
w.mustAccept('pA', { schema: 'config-v1', key: 'g2', actor: 'n/0/1', attention: { contract: 'notify', daily: 'notify', heard: 'wake', hungerWake: '1', org: 'low', orderDone: 'low', orderFailed: 'low', research: 'low', routineStopped: 'low' } });
record(); // commit 4
w.mustAccept('pA', { schema: 'config-v1', key: 'g3', actor: 'n/0/2', routine: { plan: [g2Stage(0, SAY_HI)], maxRuns: '5', untilTick: '40', stopIfHungerAtLeast: '9', everyTicks: '1', stopAfterFailures: '3' } });
record(); // commit 5: n/0/2's routine waits for k4 below
w.mustAccept('pA', g2Command('k4', 'n/0/2', 20, g2Stage(0, SAY_HI), g2Stage(5, SAY_HI)));
record(); // commit 6
for (let i = 0; i < 12; i++) {
  w.tick();
  record(); // commit 7 + i is the tick T = i + 1
}
const tickCommit = (T: number): number => 6 + T;

const forgeAt = (index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> => {
  const c = loose(w.commits[index]!);
  change(c);
  const forged = forgeOn(states[index - 1]!, c);
  return historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
};

describe('verify and replay a history with incarnation, configs, speech and routines', () => {
  it('verifies from Genesis (the incarnate commit re-executed) and replays to the last state', () => {
    expect(w.commits[1]!.record.kind).toBe('incarnate');
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true, code: 'VERIFIED', verifiedCommits: String(w.commits.length) });
    expect(replay(historyOf(w), { resume: true }).head).toEqual(w.state.head());
    // what the history holds: heard items, routine orders, the routine that waited, daily items
    const kinds = new Set(w.state.rows('exp').map((r) => r.kind));
    expect([...kinds].sort()).toEqual(['born', 'daily', 'heard', 'order', 'routineStopped']);
    expect(w.state.rows('order').filter((o) => o.issuer[0] === 'sys/routine').length).toBeGreaterThan(3);
  });

  it('an incarnate commit whose input the rules refuse (the principal already has a body) is a re-execution mismatch', () => {
    const second = incarnate(w.state, w.env, 'pN', 's/1');
    if (second.code !== 'INCARNATED') throw new Error(second.code);
    const c = loose(second.commit);
    c.record.input = { principalId: 'pM', settlementId: 's/1' };
    const forged = forgeOn(w.state, c);
    const h = historyOf(w).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('actor', 'm/2')).toBeDefined();
    expectMismatch(verify(h, testRegistry()), { commitNo: String(w.commits.length), what: 'reexecution' });
  });
});

describe('experience, routine and incarnation forgeries', () => {
  it('a "heard" item that did not happen (n/1/0 is far from n/0/0), with expSeq raised to match: replay accepts it, verify does not', () => {
    const index = tickCommit(1);
    const h = forgeAt(index, (c) => {
      const muse = states[index - 1]!.get('muse', 'n/1/0')!;
      const seq = (BigInt(muse.expSeq) + 1n).toString();
      const heard = c.record.control.find((ch) => ch.table === 'exp' && (ch.after as ExpRow).kind === 'heard')!.after as ExpRow;
      c.record.control.push(
        { table: 'exp', key: ['n/1/0', seq], before: null, after: { ...heard, actorId: 'n/1/0', seq } },
        { table: 'muse', key: 'n/1/0', before: JSON.parse(JSON.stringify(muse)), after: { ...muse, expSeq: seq } },
      );
      sortChanges(c.record.control);
    });
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.get('exp', ['n/1/0', '1'])).toMatchObject({ kind: 'heard', speaker: 'n/0/0' });
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'exp' });
  });

  it('a deleted experience row (a later commit removes an earlier item): replay accepts it, verify does not', () => {
    const index = tickCommit(3);
    const h = forgeAt(index, (c) => {
      const row = states[index - 1]!.get('exp', ['n/0/1', '1'])!;
      c.record.control.push({ table: 'exp', key: ['n/0/1', '1'], before: JSON.parse(JSON.stringify(row)), after: null });
      sortChanges(c.record.control);
    });
    expect(replay(h, { resume: true }).state.get('exp', ['n/0/1', '1'])).toBeUndefined();
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'exp', key: ['n/0/1', '1'] });
  });

  it('an experience item left out of the log (heard, with expSeq kept): replay accepts it, verify does not', () => {
    const index = tickCommit(1);
    const h = forgeAt(index, (c) => {
      const dropped = c.record.control.find((ch) => ch.table === 'exp' && indepC1(ch.key) === indepC1(['n/0/3', '1']))!;
      c.record.control = c.record.control.filter((ch) => ch !== dropped && !(ch.table === 'muse' && ch.key === 'n/0/3'));
    });
    expect(replay(h, { resume: true }).state.get('muse', 'n/0/3')!.expSeq).toBe('0');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'exp', key: ['n/0/3', '1'] });
  });

  it('a routine order made while its body had a live order (n/0/2 waits for k4): replay accepts it, verify does not', () => {
    // k4 runs its stage 0 at T = 1 and its stage 1 at T = 6: n/0/2's routine waits until then
    const T = 2;
    const index = tickCommit(T);
    expect(states[index]!.get('order', 'o/5')?.status).toBe('waiting');
    expect(states[index]!.get('order', `r/${String(T)}/n/0/2`)).toBeUndefined();
    const h = forgeAt(index, (c) => {
      const base = states[index - 1]!;
      const muse = base.get('muse', 'n/0/2')!;
      const routine = muse.routine!;
      const orderId = `r/${String(T)}/n/0/2`;
      const issuer = ['sys/routine', 'n/0/2'];
      const counters = c.record.control.find((ch) => ch.table === 'counters')!;
      const enqueueSeq = (BigInt((counters.after as { enqueueSeq: string }).enqueueSeq) + 1n).toString();
      (counters.after as { enqueueSeq: string }).enqueueSeq = enqueueSeq;
      c.record.control.push(
        {
          table: 'order',
          key: orderId,
          before: null,
          after: { orderId, issuer, actorId: 'n/0/2', plan: routine.plan, pc: '0', stageCount: '1', status: 'pending', reason: null, expiresTick: String(T + 1 + 4), budgetUsed: '0', resultTick: null, deltaSeqs: [] },
        },
        { table: 'job', key: `${orderId}/0`, before: null, after: { jobId: `${orderId}/0`, kind: 'stage', orderId, stage: '0', issuer, dueTick: String(T + 1), enqueueSeq, status: 'pending', outcome: null } },
      );
      const museChange = c.record.control.find((ch) => ch.table === 'muse' && ch.key === 'n/0/2');
      const runs = (BigInt(routine.runs) + 1n).toString();
      if (museChange === undefined) c.record.control.push({ table: 'muse', key: 'n/0/2', before: JSON.parse(JSON.stringify(muse)), after: { ...muse, routine: { ...routine, runs } } });
      else (museChange.after as { routine: { runs: string } }).routine.runs = runs;
      sortChanges(c.record.control);
    });
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.rows('order').filter((o) => o.actorId === 'n/0/2' && (o.status === 'pending' || o.status === 'waiting'))).toHaveLength(2);
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control' });
  });

  it('an incarnation that skips the population decrement (count kept, incarnated raised): replay accepts it, verify does not', () => {
    const h = forgeAt(1, (c) => {
      const change = c.deltas[0]!.changes.find((ch) => ch.table === 'population')!;
      (change.after as { count: string }).count = (change.before as { count: string }).count;
    });
    const replayed = replay(h, { resume: true }).state;
    // the population invariant breaks: Σ count = Σ start + Σ births − Σ deaths − Σ incarnated no longer holds
    let sum = 0n;
    for (const p of replayed.rows('population')) sum += BigInt(p.count) - BigInt(p.births) + BigInt(p.deaths) + BigInt(p.incarnated);
    expect(sum).toBe(3n * 3n + 1n);
    expectMismatch(verify(h, testRegistry()), { commitNo: '1', what: 'delta', table: 'population', key: 's/0' });
  });

  it('a config applied to another body than the one it names: replay accepts it, verify does not', () => {
    const h = forgeAt(4, (c) => {
      const change = c.record.control.find((ch) => ch.table === 'muse')!;
      const other = states[3]!.get('muse', 'n/0/4')!;
      change.key = 'n/0/4';
      change.before = JSON.parse(JSON.stringify(other));
      change.after = { ...other, attention: (change.after as { attention: unknown }).attention };
      sortChanges(c.record.control);
    });
    expect(replay(h, { resume: true }).state.get('muse', 'n/0/4')!.attention.heard).toBe('wake');
    expectMismatch(verify(h, testRegistry()), { commitNo: '4', what: 'control', table: 'muse' });
  });
});

describe('a rules switch and routine orders (phase2-rules-m1 §12)', () => {
  it('a switch that leaves a live routine order running (and writes no "order" item): replay accepts it, verify does not', () => {
    const v = new G2World();
    v.mustAccept('pA', { schema: 'config-v1', key: 'g1', actor: 'n/0/0', routine: { plan: [g2Stage(0, SAY_HI), g2Stage(2, SAY_HI)], maxRuns: '9', untilTick: '40', stopIfHungerAtLeast: '9', everyTicks: '1', stopAfterFailures: '3' } });
    v.tick(2); // r/1/n/0/0 waits for its stage 1, due at 4
    const before = v.state;
    expect(v.switchRules(RULES_R14V2_DIGEST).code).toBe('RULES_SWITCHED');
    const index = v.commits.length - 1;
    const honest = v.commits[index]!;
    expect(honest.record.control.map((ch) => `${ch.table} ${indepC1(ch.key)}`)).toEqual([
      'exp ["n/0/0","1"]',
      'job "r/1/n/0/0/1"',
      'muse "n/0/0"',
      'order "r/1/n/0/0"',
      'rules "rules"',
    ]);
    // the forgery keeps only the rules row: the routine order stays live, its job pending, no experience
    const c = loose(honest);
    c.record.control = c.record.control.filter((ch) => ch.table === 'rules');
    const forged = forgeOn(before, c);
    const h = historyOf({ commits: v.commits.slice(0, index), env: v.env }).put(asRecorded(forged.commit));
    const replayed = replay(h, { resume: true }).state;
    expect(replayed.get('order', 'r/1/n/0/0')?.status).toBe('waiting');
    expect(replayed.get('rules', 'rules')?.rules).toBe(RULES_R14V2_DIGEST);
    expect(verify(historyOf(v), testRegistry())).toMatchObject({ ok: true });
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'exp', key: ['n/0/0', '1'] });
  });
});
