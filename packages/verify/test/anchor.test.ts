// A snapshot must stand on the commit it claims (architecture §11): when the
// source holds that commit, the snapshot's roots, tick, rules and log head must
// be the ones the commit records. A self-consistent snapshot that contradicts
// its commit is CORRUPT_HISTORY for replay and verify alike. A source that
// does not hold the commit (tail-only) still takes the snapshot on trust.
import { describe, expect, it } from 'vitest';
import { CorruptHistoryError, WorldState, defaultRegistry } from '../../core/src/index.ts';
import { K1, K2, World } from '../../core/test/helpers.ts';
import { MemoryHistory, replay, snapshotOf, verify } from '../src/index.ts';
import type { Snapshot } from '../src/index.ts';
import { MANIFEST, Recorder, historyOf, loose, reseal } from './forge.ts';

/** commit 0 genesis, 1 accept k1, 2 accept k2, 3..8 ticks 1..6 (spec §7). */
function baseline(): { w: World; states: WorldState[] } {
  const w = new World();
  const rec = new Recorder(w);
  rec.run((x) => x.mustAccept('pA', K1));
  rec.run((x) => x.mustAccept('pA', K2));
  for (let i = 0; i < 6; i++) rec.run((x) => x.tick());
  return { w, states: rec.states };
}

/**
 * The reviewer's forgery (h8): A's balance set to 1,000,000 in a snapshot, every
 * root and head field recomputed from the rows, commitNo and logHead kept. The
 * snapshot is consistent with itself and contradicts the commit it names.
 */
function forgedSnapshot(at: WorldState): Snapshot {
  const s = JSON.parse(JSON.stringify(snapshotOf(at))) as { state: { balance: [string[], { qty: string }][] } } & Snapshot;
  for (const pair of s.state.balance) if (pair[0][0] === 'A') pair[1].qty = '1000000';
  const rows: { table: never; key: never; row: never }[] = [];
  for (const domain of ['state', 'control'] as const) {
    for (const [table, list] of Object.entries(s[domain])) for (const [key, row] of list) rows.push({ table: table as never, key: key as never, row: row as never });
  }
  const rebuilt = WorldState.fromRows(rows, { commitNo: BigInt(s.commitNo), logHead: s.head.logHead });
  return { commitNo: s.commitNo, head: rebuilt.head(), state: s.state, control: s.control };
}

function corruptOf(fn: () => unknown): CorruptHistoryError {
  try {
    fn();
  } catch (e) {
    if (e instanceof CorruptHistoryError) return e;
    throw e;
  }
  throw new Error('expected CorruptHistoryError');
}

describe('snapshot anchoring', () => {
  const { w, states } = baseline();

  it('the forged snapshot is self-consistent and keeps the log head of commit 6', () => {
    const forged = forgedSnapshot(states[6]!);
    expect(forged.head.logHead).toBe(w.commits[6]!.hash);
    expect(forged.head.stateRoot).not.toBe(w.commits[6]!.record.stateRoot);
  });

  it('replay refuses a snapshot whose roots contradict the commit it stands on', () => {
    const h = historyOf(w, [forgedSnapshot(states[6]!)]);
    const e = corruptOf(() => replay(h, { fromSnapshot: 6n, resume: true }));
    expect(e).toMatchObject({ code: 'CORRUPT_HISTORY', commitNo: '6' });
    expect(e.message).toMatch(/stateRoot/);
    // also when nothing would be applied after it (the snapshot is the last point)
    const last = historyOf(w, [forgedSnapshot(states[8]!)]);
    expect(() => replay(last, { fromSnapshot: 8n, resume: true })).toThrow(CorruptHistoryError);
  });

  it('verify refuses it as a starting point, even with zero later commits', () => {
    const h = historyOf(w, [forgedSnapshot(states[6]!)]);
    expect(verify(h, defaultRegistry(), { fromSnapshot: 6n })).toMatchObject({
      ok: false,
      code: 'CORRUPT_HISTORY',
      basis: 'trusted-boundary',
      verifiedCommits: '0',
      mismatch: { commitNo: '6', what: 'snapshot' },
    });
    const last = historyOf(w, [forgedSnapshot(states[8]!)]);
    const result = verify(last, defaultRegistry(), { fromSnapshot: 8n });
    expect(result.code).toBe('CORRUPT_HISTORY'); // used to be VERIFIED
    expect(result).toMatchObject({ mismatch: { commitNo: '8', what: 'snapshot' } });
  });

  it('every anchored field is compared on its own: roots, tick, rules, log head, and the commit hash itself', () => {
    const honest = snapshotOf(states[6]!);
    // the honest snapshot on the honest commit is accepted
    expect(replay(historyOf(w, [honest]), { fromSnapshot: 6n, resume: true }).head).toEqual(w.state.head());
    // commit 6 altered in one field (and re-hashed unless said otherwise); the snapshot keeps its rows and
    // names the altered commit's hash as its log head, so exactly one comparison can fail
    const withCommit = (patch: (c: ReturnType<typeof loose>) => void, rehash = true): MemoryHistory => {
      const c = loose(w.commits[6]!);
      patch(c);
      if (rehash) reseal(c);
      const snapshot = { ...honest, head: { ...honest.head, logHead: c.hash } };
      const h = historyOf(w, [snapshot]);
      h.put(c as never);
      return h;
    };
    const cases: [string, MemoryHistory, RegExp][] = [
      ['stateRoot', withCommit((c) => (c.record.stateRoot = 'b'.repeat(64))), /stateRoot/],
      ['controlRoot', withCommit((c) => (c.record.controlRoot = 'c'.repeat(64))), /controlRoot/],
      ['tick', withCommit((c) => (c.record.tickAfter = '9')), /tick/],
      ['rules', withCommit((c) => (c.record.rules = 'd'.repeat(64))), /rules/],
      ['log head', withCommit((c) => (c.hash = 'a'.repeat(64)), false), /does not hash to|hash/],
      ['commit hash', withCommit((c) => (c.record.cutoff = '99'), false), /does not hash to/],
    ];
    for (const [name, h, pattern] of cases) {
      const e = corruptOf(() => replay(h, { fromSnapshot: 6n, resume: true }));
      expect(e.message, name).toMatch(pattern);
      expect(e.commitNo, name).toBe('6');
      expect(verify(h, defaultRegistry(), { fromSnapshot: 6n }), name).toMatchObject({ ok: false, mismatch: { commitNo: '6', what: 'snapshot' } });
    }
    // the log head itself: a snapshot naming another commit's hash
    const elsewhere = historyOf(w, [{ ...honest, head: { ...honest.head, logHead: w.commits[5]!.hash } }]);
    expect(corruptOf(() => replay(elsewhere, { fromSnapshot: 6n, resume: true })).message).toMatch(/log head is not the hash of commit 6/);
  });

  it('a tail-only source (the commit is not held) still takes the snapshot on trust, labelled as such', () => {
    const forged = forgedSnapshot(states[8]!);
    const tail = new MemoryHistory(MANIFEST, [], [forged]);
    expect(replay(tail, { fromSnapshot: 8n, resume: true })).toMatchObject({ basis: 'snapshot', appliedCommits: '0', head: forged.head });
    expect(verify(tail, defaultRegistry(), { fromSnapshot: 8n })).toMatchObject({ ok: true, basis: 'trusted-boundary', trustedBoundary: '8', verifiedCommits: '0' });
  });
});

describe('chain linkage is reported on its own', () => {
  const { w } = baseline();

  it('a commit whose own hash is valid but whose prevHash points elsewhere is a prevHash mismatch, not a hash mismatch', () => {
    const h = historyOf(w);
    const relinked = loose(w.commits[4]!);
    reseal(relinked, w.commits[2]!.hash); // hash recomputed: the commit is consistent with itself
    h.put(relinked as never);
    expect(verify(h, defaultRegistry())).toMatchObject({ ok: false, mismatch: { commitNo: '4', what: 'hash', field: 'prevHash' } });
    expect(() => replay(h, { resume: true })).toThrow(/commit 4: prevHash does not match the log head/);
  });
});
