import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CorruptHistoryError, WorldState, applyCommit, genesis, makeEnv } from '../src/index.ts';
import type { CommitBundle, Key, Row, TableName } from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1, K2, World, cancel, expectIndexesMatchRows, expectRootsConsistent, indepC1, indepH, indepRowHash, snapshotOf } from './helpers.ts';
import { drive, fcParams, scenarioArb } from './history.ts';

/** What a store would hand back: plain JSON, no shared object identity with the live state. */
const stored = (bundle: CommitBundle): CommitBundle => JSON.parse(JSON.stringify(bundle)) as CommitBundle;
const loose = (bundle: CommitBundle): LooseBundle => JSON.parse(JSON.stringify(bundle)) as LooseBundle;

// Writable, loosely typed mirrors of the record types, for building corrupt history.
type LooseRow = Record<string, unknown>;
type LooseChange = { table: TableName; key: Key; beforeHash: string | null; after: LooseRow | null };
type LooseDelta = {
  deltaSeq: string;
  tick: string;
  execIndex: string;
  class: string;
  cause: { jobId: string; orderId: string; stage: string };
  rules: string;
  ops: LooseRow[];
  changes: LooseChange[];
  rng: unknown[];
};
type LooseBundle = {
  record: {
    commitNo: string;
    kind: string;
    cutoff: string;
    executed: { jobId: string; outcome: string; reason: string | null; deltaSeq: string | null }[];
    deltas: string[];
    control: LooseChange[];
    stateRoot: string;
    controlRoot: string;
  };
  hash: string;
  prevHash: string;
  deltas: LooseDelta[];
};

/** The state rebuilt from its dumped rows and head, the way a snapshot restore does it. */
function restoreFromDump(state: WorldState): WorldState {
  const dump = JSON.parse(JSON.stringify(state.dump())) as { state: Record<string, [Key, Row][]>; control: Record<string, [Key, Row][]> };
  const rows = [...Object.entries(dump.state), ...Object.entries(dump.control)].flatMap(([table, list]) =>
    list.map(([key, row]) => ({ table: table as TableName, key, row })),
  );
  return WorldState.fromRows(rows, { commitNo: state.commitNo, logHead: state.logHead });
}

/** Everything the derived indexes answer, as plain data. */
function indexView(state: WorldState): unknown {
  const tick = BigInt(state.head().tick);
  return {
    pending: state.pendingJobs().map((p) => [p.key, p.dueTick.toString(), p.enqueueSeq.toString()]),
    due: state.duePendingJobs(tick + 1n).length,
    live: [state.liveOrderCount(), ...['pA', 'pB', 'pG', 'pX'].map((p) => [state.liveOrderCountOf(p), state.pendingCancelCountOf(p), state.liveUnitCountOf(p)])],
    admissions: ['pA', 'pB', 'pG', 'pX'].flatMap((p) => [tick, tick + 1n].map((t) => state.inboxCountOf(p, t.toString()))),
  };
}

/** Re-seal a tampered bundle so that every digest and the commit hash are consistent again. */
function reseal(bundle: LooseBundle): CommitBundle {
  bundle.record.deltas = bundle.deltas.map((d) => indepH('delta-v2', d));
  bundle.hash = indepH('commit-v2', bundle.prevHash, bundle.record);
  return bundle as unknown as CommitBundle;
}

function baseline(): World {
  const w = new World();
  w.mustAccept('pA', K1);
  w.mustAccept('pA', K2);
  w.tick(1);
  w.mustAccept('pA', cancel('c1', 'k1')); // k1 is waiting for its second stage
  w.tick(5);
  return w;
}

function expectCorrupt(fn: () => unknown, pattern: RegExp, where?: { table: TableName; key: Key }): void {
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
  if (where !== undefined) {
    expect(e.table).toBe(where.table);
    expect(e.key).toEqual(where.key);
  }
}

describe('applyCommit: replay without rule evaluation', () => {
  it('replaying the spec §7 history from genesis reproduces roots, head and rows at every commit', () => {
    const live = new World();
    const liveStates: WorldState[] = [live.state];
    const record = (): void => void liveStates.push(live.state);
    live.mustAccept('pA', K1);
    record();
    live.mustAccept('pA', K2);
    record();
    for (let i = 0; i < 6; i++) {
      live.tick();
      record();
    }

    let replayed = genesis(makeEnv(G1_SEED, G1_PARAMS)).state;
    expect(replayed.logHead).toBe(live.commits[0]!.hash);
    live.commits.slice(1).forEach((bundle, i) => {
      const before = replayed;
      const snapshot = snapshotOf(before);
      replayed = applyCommit(before, stored(bundle));
      expect(snapshotOf(before)).toBe(snapshot); // the input state is not modified
      const expected = liveStates[i + 1]!;
      expect(replayed.head()).toEqual(expected.head());
      expect(replayed.stateRoot).toBe(bundle.record.stateRoot);
      expect(replayed.controlRoot).toBe(bundle.record.controlRoot);
      expect(replayed.logHead).toBe(bundle.hash);
      expect(indepC1(replayed.dump())).toBe(indepC1(expected.dump()));
    });
    expect(replayed.head()).toMatchObject({ commitNo: '8', tick: '6', lastDelta: '2' });
    expectRootsConsistent(replayed);
  });

  it('replay can start from a snapshot of any commit (rows + head) instead of genesis', () => {
    const w = baseline();
    // rebuild the state as of commit 3 (after tick 1) from dumped rows, the way a snapshot restore would
    let at3 = genesis(makeEnv(G1_SEED, G1_PARAMS)).state;
    for (const b of w.commits.slice(1, 4)) at3 = applyCommit(at3, b);
    const dump = JSON.parse(JSON.stringify(at3.dump())) as { state: Record<string, [Key, Row][]>; control: Record<string, [Key, Row][]> };
    const rows = [...Object.entries(dump.state), ...Object.entries(dump.control)].flatMap(([table, list]) =>
      list.map(([key, row]) => ({ table: table as TableName, key, row })),
    );
    let restored = WorldState.fromRows(rows, { commitNo: 3n, logHead: w.commits[3]!.hash });
    expect(restored.head()).toEqual(at3.head());
    for (const b of w.commits.slice(4)) restored = applyCommit(restored, stored(b));
    expect(restored.head()).toEqual(w.state.head());
    expect(indepC1(restored.dump())).toBe(indepC1(w.state.dump()));
  });

  it('property: folding applyCommit over recorded bundles reproduces the live state at every commit', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const heads: ReturnType<WorldState['head']>[] = [];
        const result = drive(scenario, (step) => {
          if (step.commit !== null) heads.push(step.after.head());
        });
        let replayed = genesis(makeEnv(scenario.seed, scenario.params)).state;
        expect(replayed.logHead).toBe(result.genesisCommit.hash);
        expectIndexesMatchRows(replayed);
        result.commits.slice(1).forEach((bundle, i) => {
          replayed = applyCommit(replayed, stored(bundle));
          expect(replayed.head()).toEqual(heads[i]);
          expect(replayed.stateRoot).toBe(bundle.record.stateRoot);
          expect(replayed.controlRoot).toBe(bundle.record.controlRoot);
          expect(replayed.logHead).toBe(bundle.hash);
          // derived indexes of a replayed state, and of the same rows restored through fromRows (a snapshot)
          expectIndexesMatchRows(replayed);
          const restored = restoreFromDump(replayed);
          expectIndexesMatchRows(restored);
          expect(indexView(restored)).toEqual(indexView(replayed));
        });
        expect(replayed.head()).toEqual(result.state.head());
        expect(indepC1(replayed.dump())).toBe(indepC1(result.state.dump()));
        expect(replayed.recomputeRoots()).toEqual({ stateRoot: result.state.stateRoot, controlRoot: result.state.controlRoot });
      }),
      fcParams(100),
    );
  });
});

describe('applyCommit: corrupt history is rejected', () => {
  const w = baseline();
  const genesisState = w.genesisState;
  /** State just before commit `n`. */
  const stateBefore = (n: number): WorldState => {
    let s = genesisState;
    for (const b of w.commits.slice(1, n)) s = applyCommit(s, b);
    return s;
  };
  const TICK1 = 3; // commit 3 is tick 1: one delta (A→B 3) and the INSUFFICIENT failure of k2

  it('tampering one beforeHash makes applyCommit throw (digest check)', () => {
    const bundle = loose(w.commits[TICK1]!);
    bundle.deltas[0]!.changes[0]!.beforeHash = indepRowHash('balance', ['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '11' });
    const before = stateBefore(TICK1);
    const snapshot = snapshotOf(before);
    expectCorrupt(() => applyCommit(before, bundle as unknown as CommitBundle), /delta 0 digest mismatch/);
    expect(snapshotOf(before)).toBe(snapshot);
  });

  it('a tampered beforeHash with consistently recomputed digests still fails: it is checked against the rowHash of the current row', () => {
    const bundle = loose(w.commits[TICK1]!);
    // a well-formed hash of a plausible row that is not the current one
    bundle.deltas[0]!.changes[0]!.beforeHash = indepRowHash('balance', ['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '11' });
    const before = stateBefore(TICK1);
    expectCorrupt(() => applyCommit(before, reseal(bundle)), /before-image mismatch/, { table: 'balance', key: ['A', 'grain'] });
    // the honest beforeHash is the rowHash of the row as it stands
    expect(w.commits[TICK1]!.deltas[0]!.changes[0]!.beforeHash).toBe(indepRowHash('balance', ['A', 'grain'], before.get('balance', ['A', 'grain'])));
  });

  it('a tampered control beforeHash with a recomputed hash fails at that row', () => {
    const bundle = loose(w.commits[TICK1]!);
    const change = bundle.record.control.find((c) => c.table === 'order' && c.key === 'o/2')!;
    change.beforeHash = indepRowHash('order', 'o/2', { ...stateBefore(TICK1).get('order', 'o/2')!, budgetUsed: '1' });
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(bundle)), /before-image mismatch/, { table: 'order', key: 'o/2' });
  });

  it('a beforeHash that claims a missing row exists (and the reverse) fails', () => {
    const accept1 = loose(w.commits[1]!);
    const created = accept1.record.control.find((c) => c.table === 'order')!;
    created.beforeHash = indepRowHash('order', 'o/1', created.after);
    expectCorrupt(() => applyCommit(genesisState, reseal(accept1)), /before-image mismatch/, { table: 'order', key: 'o/1' });

    const tick1 = loose(w.commits[TICK1]!);
    tick1.deltas[0]!.changes[1]!.beforeHash = null;
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(tick1)), /before-image mismatch/, { table: 'balance', key: ['B', 'grain'] });
  });

  it('a beforeHash that is neither null nor a Hex64, or a v1-shaped item carrying the before-row, is a malformed record', () => {
    for (const bad of ['', 'F'.repeat(64), 'f'.repeat(63), 'null']) {
      const tick1 = loose(w.commits[TICK1]!);
      (tick1.deltas[0]!.changes[0] as Record<string, unknown>)['beforeHash'] = bad;
      expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(tick1)), /malformed record/);
    }
    for (const bad of [7, undefined]) {
      // not a C1 value at all: the record cannot even be hashed
      const tick1 = loose(w.commits[TICK1]!);
      (tick1.record.control[0] as Record<string, unknown>)['beforeHash'] = bad;
      expectCorrupt(() => applyCommit(stateBefore(TICK1), tick1 as unknown as CommitBundle), /malformed record|commit hash mismatch/);
    }
    const v1Shaped = loose(w.commits[TICK1]!);
    const item = v1Shaped.record.control[0]! as unknown as Record<string, unknown>;
    item['before'] = stateBefore(TICK1).get('clock', 'clock');
    delete item['beforeHash'];
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(v1Shaped)), /malformed record/);
  });

  it('a tampered `after` fails on the root, even with recomputed digests', () => {
    const bundle = loose(w.commits[TICK1]!);
    (bundle.deltas[0]!.changes[1]!.after as LooseRow)['qty'] = '300';
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(bundle)), /stateRoot mismatch/);
    const control = loose(w.commits[TICK1]!);
    (control.record.control.find((c) => c.table === 'order' && c.key === 'o/2')!.after as LooseRow)['status'] = 'completed';
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(control)), /controlRoot mismatch/);
  });

  it('record fields are covered by the commit hash', () => {
    for (const mutate of [
      (b: LooseBundle) => (b.record.cutoff = '9'),
      (b: LooseBundle) => (b.record.executed[1]!.reason = 'NOT_AVAILABLE'),
      (b: LooseBundle) => (b.record.stateRoot = '0'.repeat(64)),
      (b: LooseBundle) => b.record.executed.reverse(),
      (b: LooseBundle) => (b.hash = 'f'.repeat(64)),
    ]) {
      const bundle = loose(w.commits[TICK1]!);
      mutate(bundle);
      expectCorrupt(() => applyCommit(stateBefore(TICK1), bundle as unknown as CommitBundle), /commit hash mismatch/);
    }
  });

  it('chain position: skipped, repeated, reordered and foreign commits are rejected', () => {
    const s2 = stateBefore(3); // state after commit 2
    expectCorrupt(() => applyCommit(s2, w.commits[4]!), /expected commitNo 3/); // skipped
    expectCorrupt(() => applyCommit(s2, w.commits[2]!), /expected commitNo 3/); // repeated
    expectCorrupt(() => applyCommit(s2, w.commits[0]!), /genesis commit is regenerated/);
    // a commit 3 from another history (different acceptance order)
    const other = new World();
    other.mustAccept('pA', K2);
    other.mustAccept('pA', K1);
    other.tick();
    expectCorrupt(() => applyCommit(s2, other.commits[3]!), /prevHash does not match/);
    // right number and hash, but re-parented onto a different log head
    const reparented = loose(w.commits[3]!);
    reparented.prevHash = other.commits[2]!.hash;
    expectCorrupt(() => applyCommit(s2, reseal(reparented)), /prevHash does not match/);
  });

  it('missing, extra or misplaced deltas are rejected', () => {
    const missing = loose(w.commits[TICK1]!);
    missing.deltas = [];
    expectCorrupt(() => applyCommit(stateBefore(TICK1), missing as unknown as CommitBundle), /delta count mismatch/);
    const extra = loose(w.commits[TICK1]!);
    extra.deltas.push(JSON.parse(JSON.stringify(extra.deltas[0])));
    expectCorrupt(() => applyCommit(stateBefore(TICK1), extra as unknown as CommitBundle), /delta count mismatch/);
    // a delta that touches a control table, sealed consistently
    const wrongDomain = loose(w.commits[TICK1]!);
    wrongDomain.deltas[0]!.changes[0]!.table = 'order';
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(wrongDomain)), /not in the state domain/);
    const wrongControl = loose(w.commits[TICK1]!);
    wrongControl.record.control[0]!.table = 'balance';
    expectCorrupt(() => applyCommit(stateBefore(TICK1), reseal(wrongControl)), /not in the control domain/);
  });

  it('malformed rows (JSON numbers) in a sealed record are reported as corrupt, not as a crash', () => {
    const bundle = loose(w.commits[1]!);
    (bundle.record.control[0]!.after as Record<string, unknown>)['acceptSeq'] = 1;
    bundle.hash = 'a'.repeat(64);
    expectCorrupt(() => applyCommit(genesisState, bundle as unknown as CommitBundle), /malformed record|commit hash mismatch/);
    // a malformed key or table inside an otherwise well-formed change
    for (const mutate of [
      (b: LooseBundle) => ((b.record.control[0] as { key: unknown }).key = 7),
      (b: LooseBundle) => ((b.record as { commitNo: unknown }).commitNo = 1),
    ]) {
      const broken = loose(w.commits[1]!);
      mutate(broken);
      expectCorrupt(() => applyCommit(genesisState, broken as unknown as CommitBundle), /malformed record|not an IntString/);
    }
    // well-formed C1 but structurally wrong, sealed consistently so that the hash checks pass
    const emptyKey = loose(w.commits[1]!);
    (emptyKey.record.control[0] as { key: unknown }).key = [];
    expectCorrupt(() => applyCommit(genesisState, reseal(emptyKey)), /malformed record/);
    const unknownTable = loose(w.commits[1]!);
    (unknownTable.record.control[0] as { table: unknown }).table = 'nope';
    expectCorrupt(() => applyCommit(genesisState, reseal(unknownTable)), /not in the control domain/);
  });

  it('applying a stored bundle neither freezes nor aliases the caller\'s objects', () => {
    const bundle = stored(w.commits[TICK1]!);
    const next = applyCommit(stateBefore(TICK1), bundle);
    const change = bundle.deltas[0]!.changes[0]!;
    expect(Object.isFrozen(change.after)).toBe(false);
    expect(Object.isFrozen(change.key)).toBe(false);
    (change.after as Record<string, unknown>)['qty'] = '999'; // mutating the caller's copy afterwards
    expect(next.get('balance', ['A', 'grain'])?.qty).toBe('7');
    expectRootsConsistent(next);
    // the same holds for rows handed to WorldState.fromRows
    const row = { requestId: 'r', nested: { list: ['a'] } };
    const built = WorldState.fromRows([{ table: 'decision', key: 'r', row }]);
    expect(Object.isFrozen(row)).toBe(false);
    row.nested.list.push('b');
    expect(built.get('decision', 'r')).toEqual({ requestId: 'r', nested: { list: ['a'] } });
  });

  it('boundary of responsibility: a fully consistent forgery passes Replay (detecting it is Verify\'s job)', () => {
    // Forge tick 1 so that k2 (A→B 8) "succeeds" although A cannot afford it after k1: every before-image,
    // digest, root and the commit hash are made consistent. applyCommit evaluates no rule and accepts it.
    const before = stateBefore(TICK1);
    const forged = loose(w.commits[TICK1]!);
    const k1Delta = forged.deltas[0]!;
    const fakeDelta = JSON.parse(JSON.stringify(k1Delta)) as LooseDelta;
    fakeDelta.deltaSeq = '2';
    fakeDelta.execIndex = '1';
    fakeDelta.cause = { jobId: 'j/2/0', orderId: 'o/2', stage: '0' };
    fakeDelta.ops = [{ kind: 'TRANSFER', to: 'B', resource: 'grain', qty: '8' }];
    fakeDelta.changes = [
      {
        table: 'balance',
        key: ['A', 'grain'],
        beforeHash: indepRowHash('balance', ['A', 'grain'], { actorId: 'A', resource: 'grain', qty: '7' }),
        after: { actorId: 'A', resource: 'grain', qty: '0' },
      },
      {
        table: 'balance',
        key: ['B', 'grain'],
        beforeHash: indepRowHash('balance', ['B', 'grain'], { actorId: 'B', resource: 'grain', qty: '3' }),
        after: { actorId: 'B', resource: 'grain', qty: '10' },
      },
    ];
    forged.deltas.push(fakeDelta);
    // compute the roots the forged rows lead to
    const draft = before.edit();
    for (const d of forged.deltas) for (const ch of d.changes) draft.put(ch.table, ch.key, ch.after as never);
    for (const ch of forged.record.control) draft.put(ch.table, ch.key, ch.after as never);
    const fake = draft.build();
    forged.record.stateRoot = fake.stateRoot;
    forged.record.controlRoot = fake.controlRoot;
    const accepted = applyCommit(before, reseal(forged));
    expect(accepted.get('balance', ['A', 'grain'])?.qty).toBe('0'); // 10 - 3 - 8 would be negative: only a rule check sees that
    expect(accepted.stateRoot).not.toBe(w.commits[TICK1]!.record.stateRoot);
  });
});
