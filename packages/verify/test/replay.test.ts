import { describe, expect, it } from 'vitest';
import { CorruptHistoryError, RULES_R2V2_DIGEST, tick } from '../../core/src/index.ts';
import type { WorldState } from '../../core/src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K2, WORLD_ID, World, adoption, cancel, command, indepC1, indepRowHash, paramsWith, stage, transfer } from '../../core/test/helpers.ts';
import { HistoryRangeError, MemoryHistory, replay, restoreSnapshot, snapshotOf } from '../src/index.ts';
import type { Snapshot } from '../src/index.ts';
import { MANIFEST, Recorder, asRecorded, forgeOn, historyOf, loose, rechain, reseal } from './forge.ts';

/**
 * Spec §7 baseline plus one late acceptance:
 * commit 0 genesis, 1 accept k1, 2 accept k2, 3..6 ticks 1..4, 7 accept k3 (after tick 4),
 * 8 tick 5, 9 tick 6.
 */
function baseline(): { w: World; states: WorldState[] } {
  const w = new World();
  const rec = new Recorder(w);
  rec.run((x) => x.mustAccept('pA', K1));
  rec.run((x) => x.mustAccept('pA', K2));
  for (let i = 0; i < 4; i++) rec.run((x) => x.tick());
  rec.run((x) => x.mustAccept('pA', command('k3', 'A', 20, stage(0, transfer('B', 1)))));
  rec.run((x) => x.tick());
  rec.run((x) => x.tick());
  return { w, states: rec.states };
}

function expectCorrupt(fn: () => unknown, pattern: RegExp, where?: { commitNo?: string; table?: string; key?: unknown }): CorruptHistoryError {
  let error: unknown;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(CorruptHistoryError);
  const e = error as CorruptHistoryError;
  expect(e.code).toBe('CORRUPT_HISTORY');
  expect(e.message).toMatch(pattern);
  if (where?.commitNo !== undefined) expect(e.commitNo).toBe(where.commitNo);
  if (where?.table !== undefined) expect(e.table).toBe(where.table);
  if (where?.key !== undefined) expect(e.key).toEqual(where.key);
  return e;
}

describe('MemoryHistory', () => {
  const { w } = baseline();

  it('serves the manifest, commits by number and the last commit number', () => {
    const h = historyOf(w);
    expect(h.manifest()).toEqual({ worldId: WORLD_ID, seed: G1_SEED, params: G1_PARAMS });
    expect(h.lastCommitNo()).toBe(9n);
    expect(h.commit(3n)).toEqual({ record: w.commits[3]!.record, hash: w.commits[3]!.hash, prevHash: w.commits[3]!.prevHash, deltas: w.commits[3]!.deltas });
    expect(h.commit(10n)).toBeUndefined();
    expect(h.snapshotCommitNos()).toEqual([]);
    expect(new MemoryHistory(MANIFEST).lastCommitNo()).toBeNull();
  });

  it('hands out copies: a caller can neither alias nor corrupt what is stored', () => {
    const h = historyOf(w);
    const first = h.commit(3n)!;
    (first.record as { cutoff: string }).cutoff = 'tampered';
    expect(h.commit(3n)!.record.cutoff).toBe('2');
    expect(Object.isFrozen(h.commit(3n)!.record)).toBe(false);
    expect(Object.isFrozen(w.commits[3]!.deltas[0]!.changes[0]!.after)).toBe(true); // the live bundle keeps its frozen rows
  });
});

describe('replay targets', () => {
  const { w, states } = baseline();
  const h = historyOf(w);

  it('atCommit(k) is the exact point after commit k', () => {
    for (let k = 0; k <= 9; k++) {
      const r = replay(h, { atCommit: BigInt(k) });
      expect(r.head).toEqual(states[k]!.head());
      expect(indepC1(r.state.dump())).toBe(indepC1(states[k]!.dump()));
      expect(r).toMatchObject({ commitNo: String(k), basis: 'genesis', startCommitNo: '0', appliedCommits: String(k) });
    }
    expect(replay(h, { atCommit: '7' }).head).toEqual(states[7]!.head()); // IntString form
  });

  it('resume is the last recorded commit', () => {
    const r = replay(h, { resume: true });
    expect(r.commitNo).toBe('9');
    expect(r.head).toEqual(w.state.head());
    expect(r.head).toMatchObject({ tick: '6', lastAccept: '3', lastDelta: '3' });
  });

  it('atTick(T) is the end of the tick commit that first established T; 0 is Genesis', () => {
    expect(replay(h, { atTick: 0n }).commitNo).toBe('0'); // not commit 2, although the tick is still 0 there
    expect(replay(h, { atTick: 0n }).head).toEqual(states[0]!.head());
    expect(replay(h, { atTick: 1n }).commitNo).toBe('3');
    expect(replay(h, { atTick: '4' }).commitNo).toBe('6');
    expect(replay(h, { atTick: 5n }).commitNo).toBe('8');
    expect(replay(h, { atTick: 6n }).commitNo).toBe('9');
  });

  it('AC-08 shape: atTick(4) excludes the unit accepted after tick 4; atCommit(7) includes it; the resources agree', () => {
    const atTick4 = replay(h, { atTick: 4n });
    const atCommit7 = replay(h, { atCommit: 7n });
    expect(atTick4.state.get('inbox', ['pA', 'k3'])).toBeUndefined();
    expect(atTick4.state.rows('job').filter((j) => j.status === 'pending').map((j) => j.jobId)).toEqual(['j/1/1']);
    expect(atCommit7.state.get('inbox', ['pA', 'k3'])).toBeDefined();
    expect(atCommit7.state.rows('job').filter((j) => j.status === 'pending').map((j) => j.jobId)).toEqual(['j/1/1', 'j/3/0']);
    expect(atCommit7.head.tick).toBe('4');
    expect(atCommit7.state.stateRoot).toBe(atTick4.state.stateRoot);
  });

  it('out-of-range targets are errors', () => {
    expect(() => replay(h, { atCommit: 10n })).toThrow(HistoryRangeError);
    expect(() => replay(h, { atTick: 7n })).toThrow(HistoryRangeError);
    expect(() => replay(h, { atCommit: -1n })).toThrow(HistoryRangeError);
    expect(() => replay(h, { atCommit: '01' })).toThrow(HistoryRangeError);
    expect(() => replay(h, { atTick: 'six' })).toThrow(HistoryRangeError);
    expect(() => replay(new MemoryHistory(MANIFEST), { resume: true })).toThrow(HistoryRangeError);
    try {
      replay(h, { atTick: 99n });
    } catch (e) {
      expect((e as HistoryRangeError).code).toBe('OUT_OF_RANGE');
    }
  });
});

describe('replay from a snapshot', () => {
  const { w, states } = baseline();
  const snapshots = [0, 3, 6, 7, 9].map((k) => snapshotOf(states[k]!));
  const h = historyOf(w, snapshots);

  it('a snapshot holds every row of both domains plus the head', () => {
    const s = snapshots[2]!;
    expect(s.commitNo).toBe('6');
    expect(s.head).toEqual(states[6]!.head());
    expect(Object.keys(s.state)).toEqual(['actor', 'balance', 'body', 'cell']);
    expect(Object.keys(s.control)).toEqual(['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'principal', 'rules']);
    expect(h.snapshotCommitNos()).toEqual([0n, 3n, 6n, 7n, 9n]);
    const restored = restoreSnapshot(JSON.parse(JSON.stringify(s)) as Snapshot);
    expect(restored.head()).toEqual(states[6]!.head());
    expect(restored.recomputeRoots()).toEqual({ stateRoot: states[6]!.stateRoot, controlRoot: states[6]!.controlRoot });
  });

  it('gives the same state as replaying from Genesis, for every later target', () => {
    for (const from of [0n, 3n, 6n, 7n, 9n]) {
      for (let k = Number(from); k <= 9; k++) {
        const viaSnapshot = replay(h, { atCommit: BigInt(k), fromSnapshot: from });
        const viaGenesis = replay(h, { atCommit: BigInt(k) });
        expect(viaSnapshot.head).toEqual(viaGenesis.head);
        expect(indepC1(viaSnapshot.state.dump())).toBe(indepC1(viaGenesis.state.dump()));
        expect(viaSnapshot).toMatchObject({ basis: 'snapshot', startCommitNo: from.toString(), appliedCommits: String(k - Number(from)) });
      }
    }
    expect(replay(h, { resume: true, fromSnapshot: 6n }).head).toEqual(w.state.head());
    expect(replay(h, { atTick: 5n, fromSnapshot: 6n }).commitNo).toBe('8');
    expect(replay(h, { atTick: 4n, fromSnapshot: 6n }).commitNo).toBe('6'); // the snapshot sits exactly on the commit that established tick 4
    expect(replay(h, { atTick: 0n, fromSnapshot: 0n }).commitNo).toBe('0');
  });

  it('a snapshot past the target, or a missing snapshot, is out of range', () => {
    expect(() => replay(h, { atCommit: 5n, fromSnapshot: 6n })).toThrow(HistoryRangeError);
    expect(() => replay(h, { atTick: 3n, fromSnapshot: 6n })).toThrow(HistoryRangeError);
    // commit 7 is at tick 4 too, but it is past "the end of the commit that established tick 4"
    expect(() => replay(h, { atTick: 4n, fromSnapshot: 7n })).toThrow(HistoryRangeError);
    expect(() => replay(h, { resume: true, fromSnapshot: 5n })).toThrow(/no snapshot at commit 5/);
    expect(() => replay(h, { resume: true, fromSnapshot: 12n })).toThrow(HistoryRangeError);
  });

  it('an inconsistent snapshot is rejected before anything is applied', () => {
    const tampered = (mutate: (s: any) => void, at = 6): MemoryHistory => {
      const s = JSON.parse(JSON.stringify(snapshotOf(states[at]!)));
      mutate(s);
      return historyOf(w, [s]);
    };
    // one row altered: the roots in the head no longer follow from the rows
    expectCorrupt(() => replay(tampered((s) => (s.state.balance[0][1].qty = '700')), { resume: true, fromSnapshot: 6n }), /head\.stateRoot does not follow/, { commitNo: '6' });
    expectCorrupt(() => replay(tampered((s) => (s.control.order[0][1].status = 'completed')), { resume: true, fromSnapshot: 6n }), /head\.controlRoot does not follow/);
    expectCorrupt(() => replay(tampered((s) => s.state.balance.pop()), { resume: true, fromSnapshot: 6n }), /does not follow/);
    // head fields that contradict the rows
    expectCorrupt(() => replay(tampered((s) => (s.head.tick = '5')), { resume: true, fromSnapshot: 6n }), /head\.tick does not follow/);
    expectCorrupt(() => replay(tampered((s) => (s.head.lastDelta = '9')), { resume: true, fromSnapshot: 6n }), /head\.lastDelta/);
    // structure
    expectCorrupt(() => replay(tampered((s) => delete s.control.decision), { resume: true, fromSnapshot: 6n }), /exactly the control tables/);
    expectCorrupt(() => replay(tampered((s) => (s.state.extra = [])), { resume: true, fromSnapshot: 6n }), /exactly the state tables/);
    expectCorrupt(() => replay(tampered((s) => (s.state.balance[0][1].qty = 7)), { resume: true, fromSnapshot: 6n }), /rows cannot be loaded/);
    expectCorrupt(() => replay(tampered((s) => s.state.balance.push(s.state.balance[0])), { resume: true, fromSnapshot: 6n }), /rows cannot be loaded/);
    expectCorrupt(() => replay(tampered((s) => (s.head.logHead = 'zz')), { resume: true, fromSnapshot: 6n }), /logHead/);
    // a consistent snapshot filed under the wrong commit number
    const misfiled = JSON.parse(JSON.stringify(snapshotOf(states[3]!)));
    const h2 = new MemoryHistory(MANIFEST, w.commits);
    (h2 as unknown as { putSnapshot(s: Snapshot): void }).putSnapshot({ ...misfiled });
    const lying = { ...misfiled, commitNo: '6' };
    expectCorrupt(() => replay(new MemoryHistory(MANIFEST, w.commits, [lying]), { resume: true, fromSnapshot: 6n }), /head\.commitNo does not follow/);
  });

  it('a snapshot from another history, or another world definition, is rejected (world attribution)', () => {
    // same commit number, different history: the log head is not the hash of this history's commit 3
    const other = new World();
    other.mustAccept('pA', K2);
    other.mustAccept('pA', K1);
    other.tick();
    const foreign = snapshotOf(other.state);
    expectCorrupt(() => replay(historyOf(w, [foreign]), { resume: true, fromSnapshot: 3n }), /log head is not the hash of commit 3/, { commitNo: '3' });
    // a world generated from other params
    const otherParams = new World(paramsWith({ limits: { tickBudget: '12' } }));
    const h3 = new MemoryHistory(MANIFEST, [], [snapshotOf(otherParams.state)]);
    h3.put(otherParams.commits[0]!);
    expectCorrupt(() => replay(h3, { resume: true, fromSnapshot: 0n }), /not generated from the manifest params/, { table: 'rules', key: 'rules' });
  });

  it('a snapshot-only source (no earlier commits) can be continued', () => {
    const tail = new MemoryHistory(MANIFEST, w.commits.slice(7), [snapshotOf(states[6]!)]);
    expect(replay(tail, { resume: true, fromSnapshot: 6n }).head).toEqual(w.state.head());
    // without the snapshot the same source cannot be replayed: commit 0 is not there
    expectCorrupt(() => replay(tail, { resume: true }), /does not hold the genesis commit/, { commitNo: '0' });
  });
});

describe('AC-10 (1): altered history is detected by replay', () => {
  const { w, states } = baseline();
  const TICK1 = 3; // commit 3 = tick 1: delta 1 moves 3 grain from A to B

  it('one altered `after` row in a stored delta: detected at that commit', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[0]!.after!['qty'] = '8'; // A keeps one grain more
    h.put(asRecorded(c));
    expectCorrupt(() => replay(h, { resume: true }), /delta 0 digest mismatch/, { commitNo: '3' });
    expect(replay(h, { atCommit: 2n }).head).toEqual(states[2]!.head()); // everything before is still replayable
  });

  it('the same alteration with digests and hash recomputed: the root no longer matches', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[0]!.after!['qty'] = '8';
    h.put(asRecorded(reseal(c)));
    expectCorrupt(() => replay(h, { resume: true }), /stateRoot mismatch/, { commitNo: '3' });
  });

  it('one altered beforeHash (the hash of another plausible row), resealed: mismatch at the local key', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[1]!.beforeHash = indepRowHash('balance', ['B', 'grain'], { actorId: 'B', resource: 'grain', qty: '1' });
    h.put(asRecorded(reseal(c)));
    expectCorrupt(() => replay(h, { resume: true }), /before-image mismatch/, { commitNo: '3', table: 'balance', key: ['B', 'grain'] });
  });

  it('an altered control row, resealed: mismatch at the local key or the control root', () => {
    const before = historyOf(w);
    const c1 = loose(before.commit(3n)!);
    c1.record.control.find((ch) => ch.table === 'order' && ch.key === 'o/2')!.beforeHash = indepRowHash('order', 'o/2', { ...states[2]!.get('order', 'o/2')!, budgetUsed: '3' });
    before.put(asRecorded(reseal(c1)));
    expectCorrupt(() => replay(before, { resume: true }), /before-image mismatch/, { commitNo: '3', table: 'order', key: 'o/2' });
    const after = historyOf(w);
    const c2 = loose(after.commit(3n)!);
    c2.record.control.find((ch) => ch.table === 'order' && ch.key === 'o/2')!.after!['status'] = 'completed';
    after.put(asRecorded(reseal(c2)));
    expectCorrupt(() => replay(after, { resume: true }), /controlRoot mismatch/, { commitNo: '3' });
  });

  it('alteration with that commit made fully consistent: the chain breaks at the next commit', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[0]!.after!['qty'] = '8';
    h.put(asRecorded(forgeOn(states[2]!, c).commit));
    expect(replay(h, { atCommit: 3n }).state.get('balance', ['A', 'grain'])?.qty).toBe('8'); // commit 3 alone looks fine
    expectCorrupt(() => replay(h, { resume: true }), /prevHash does not match/, { commitNo: '4' });
  });

  it('alteration with every later hash and root recomputed: caught where a later commit reads the altered row', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[0]!.after!['qty'] = '8';
    const forged = forgeOn(states[2]!, c);
    h.put(asRecorded(forged.commit));
    for (const later of rechain(forged.state, w.commits.slice(4), true).commits) h.put(asRecorded(later));
    // commits 4..7 do not touch A's balance; tick 5 (commit 8) does, and its before-image is the true value 7
    expect(replay(h, { atCommit: 7n }).commitNo).toBe('7');
    expectCorrupt(() => replay(h, { resume: true }), /before-image mismatch/, { commitNo: '8', table: 'balance', key: ['A', 'grain'] });
  });

  it('the same with only hashes recomputed: caught at the next commit by its root', () => {
    const h = historyOf(w);
    const c = loose(h.commit(3n)!);
    c.deltas[0]!.changes[0]!.after!['qty'] = '8';
    const forged = forgeOn(states[2]!, c);
    h.put(asRecorded(forged.commit));
    for (const later of rechain(forged.state, w.commits.slice(4), false).commits) h.put(asRecorded(later));
    expectCorrupt(() => replay(h, { resume: true }), /stateRoot mismatch/, { commitNo: '4' });
  });

  it('missing, duplicated, reordered and foreign commits', () => {
    const gap = historyOf(w).remove(5n);
    expectCorrupt(() => replay(gap, { resume: true }), /missing from the source/, { commitNo: '5' });
    expect(replay(gap, { atCommit: 4n }).commitNo).toBe('4');

    const swapped = historyOf(w);
    const five = loose(swapped.commit(5n)!);
    five.record.commitNo = '4';
    swapped.put(asRecorded(five)); // commit 5 stored in slot 4
    expectCorrupt(() => replay(swapped, { resume: true }), /prevHash does not match|commit hash mismatch/, { commitNo: '4' });

    const otherWorld = new World();
    otherWorld.mustAccept('pA', K2);
    // a commit 1 from another history of the same genesis is a valid continuation of commit 0 —
    // the splice shows at commit 2, whose prevHash names the original commit 1
    const foreign = historyOf(w).put(otherWorld.commits[1]!);
    expect(replay(foreign, { atCommit: 1n }).state.get('inbox', ['pA', 'k2'])).toBeDefined();
    expectCorrupt(() => replay(foreign, { resume: true }), /prevHash does not match/, { commitNo: '2' });
    expect(TICK1).toBe(3);
  });

  it('a history that is not this world: the manifest seed or params do not regenerate commit 0', () => {
    const wrongSeed = new MemoryHistory({ ...MANIFEST, seed: `${'0'.repeat(63)}1` }, w.commits);
    expectCorrupt(() => replay(wrongSeed, { resume: true }), /not the one generated from the manifest/, { commitNo: '0' });
    const wrongParams = new MemoryHistory({ ...MANIFEST, params: paramsWith({ balances: { A: '11' } }) }, w.commits);
    expectCorrupt(() => replay(wrongParams, { resume: true }), /not the one generated from the manifest/, { commitNo: '0' });
    // a tampered genesis record
    const h = historyOf(w);
    const g = loose(h.commit(0n)!);
    g.record.cutoff = '1';
    h.put(asRecorded(g));
    expectCorrupt(() => replay(h, { atCommit: 0n }), /commit hash mismatch/, { commitNo: '0' });
  });
});

describe('replay of rule switches and decisions evaluates nothing', () => {
  it('rules and decision commits are applied from the record alone', () => {
    const w = new World();
    w.mustAccept('pA', command('a', 'A', 9, stage(0, transfer('B', 1))));
    w.adopt(adoption('d1'));
    w.tick();
    w.switchRules(RULES_R2V2_DIGEST);
    w.mustAccept('pA', K1);
    w.mustAccept('pA', cancel('c', 'k1'));
    w.tick(2);
    w.adopt(adoption('d2', { observedTick: '3' }, { value: false }));
    const r = replay(historyOf(w), { resume: true });
    expect(r.head).toEqual(w.state.head());
    expect(r.head.rules).toBe(RULES_R2V2_DIGEST);
    expect(r.state.rows('decision')).toHaveLength(2);
    expect(indepC1(r.state.dump())).toBe(indepC1(w.state.dump()));
    // replay never asks a rule registry for the alias bundle: it runs with nothing but the source
    expect(replay.length).toBe(2);
    // and the replayed state can be continued live with the right registry
    expect(tick(r.state, w.env).commit.hash).toBe(tick(w.state, w.env).commit.hash);
  });
});
