// Spec §7: the one baseline history, driven through the `mw` executable exactly as the table reads.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASELINE_STEPS, GOLDEN, SLOW_TEST_TIMEOUT_MS, abg, commandFiles, controlRun, goldenHead, k1, k2, mw, ok, pendingJobs, rowsOf, tempDir } from './helpers.ts';

const control = controlRun(BASELINE_STEPS); // an uninterrupted run by @mw/core alone
const K1_DIGEST = '5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9';

describe('spec §7 baseline through the CLI', () => {
  it('genesis → acceptance → tick 1 → ticks 2..4 → snapshot/archive → isolated restore → ticks 5..6 → replay and verify', { timeout: SLOW_TEST_TIMEOUT_MS }, async () => {
    const base = tempDir();
    const W = join(base, 'world');
    const R = join(base, 'restored');
    const file = commandFiles();
    const fK1 = file('k1', k1());
    const fK2 = file('k2', k2());

    // ---- init: the rule digests and both roots of Genesis
    const created = await ok('init', '--fixture', 'G1', '--dir', W);
    expect(created['genesis']).toMatchObject(GOLDEN.genesis);
    expect(created['head']).toEqual(control.heads[0]);
    expect((await mw('init', '--fixture', 'G1', '--dir', W)).exit).toBe(2); // re-initialising an existing world is refused

    // ---- Genesis → acceptance: k1, then k2 for the same first tick. Order k1, k2; nothing spent.
    const a1 = await ok('submit', '--dir', W, '--as', 'pA', '--file', fK1);
    expect(a1).toMatchObject({ code: 'ACCEPTED', receipt: { key: 'k1', principalSeq: '1', eligibleTick: '1', payloadDigest: K1_DIGEST, status: 'accepted' } });
    const a2 = await ok('submit', '--dir', W, '--as', 'pA', '--file', fK2);
    expect(a2).toMatchObject({ code: 'ACCEPTED', receipt: { key: 'k2', principalSeq: '2', eligibleTick: '1', status: 'accepted' } });
    let dump = await ok('inspect', '--dir', W);
    expect(abg(dump as never)).toBe('10/0/0');
    expect(dump['head']).toEqual(control.heads[2]);
    expect(rowsOf(dump as never, 'inbox').map((r) => [r.key, r.acceptSeq])).toEqual([
      ['k1', '1'],
      ['k2', '2'],
    ]);

    // ---- tick 1: k1's first stage holds (7/3/0, one delta, pc=1, one job due at 5); k2 is short and terminal, zero deltas
    const t1 = await ok('step', '--dir', W, '--count', '1');
    expect(t1).toMatchObject({ code: 'TICKED', ticks: '1', tickBefore: '0', tickAfter: '1', head: control.heads[3] });
    dump = await ok('inspect', '--dir', W);
    expect(abg(dump as never)).toBe('7/3/0');
    expect(dump['head']).toMatchObject({ tick: '1', lastDelta: '1' });
    expect(rowsOf(dump as never, 'order')).toMatchObject([
      { orderId: 'o/1', status: 'waiting', pc: '1', deltaSeqs: ['1'] },
      { orderId: 'o/2', status: 'failed', reason: 'INSUFFICIENT', resultTick: '1', deltaSeqs: [] },
    ]);
    expect(pendingJobs(dump as never)).toEqual([{ jobId: 'j/1/1', dueTick: '5', enqueueSeq: '3' }]);
    const r2 = await ok('receipt', '--dir', W, '--as', 'pA', '--key', 'k2'); // a failed order is still a completed query: exit 0
    expect(r2).toMatchObject({ code: 'OK', receipt: { status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' } });
    expect(await ok('observe', '--dir', W, '--as', 'pA')).toMatchObject({
      tick: '1',
      actors: [{ actorId: 'A', position: { x: '0', y: '0' }, balances: [{ resource: 'grain', qty: '7' }] }],
      receipts: [
        { key: 'k1', status: 'waiting', pc: '1', deltaCount: '1' },
        { key: 'k2', status: 'failed', deltaCount: '0' },
      ],
    });

    // ---- ticks 2..4: nothing changes but the clock
    const t4 = await ok('step', '--dir', W, '--count', '3');
    expect(t4).toMatchObject({ ticks: '3', tickBefore: '1', tickAfter: '4', head: control.heads[6] });
    dump = await ok('inspect', '--dir', W);
    expect(abg(dump as never)).toBe('7/3/0');
    expect(dump['head']).toMatchObject({ tick: '4', lastDelta: '1', commitNo: '6' });
    const receiptK1AtTick4 = await ok('receipt', '--dir', W, '--as', 'pA', '--key', 'k1');
    expect(receiptK1AtTick4).toMatchObject({ receipt: { status: 'waiting', pc: '1' } });
    expect(await ok('receipt', '--dir', W, '--as', 'pA', '--key', 'k2')).toEqual(r2); // the rejection is kept
    // every tick of the history can be named
    const perTick = await Promise.all(['0', '1', '2', '3', '4'].map((t) => ok('replay', '--dir', W, '--at-tick', t)));
    expect(perTick.map((r) => r['commitNo'])).toEqual(['0', '3', '4', '5', '6']);
    expect(perTick.map((r) => r['head'].stateRoot)).toEqual([0, 3, 4, 5, 6].map((n) => control.heads[n]!.stateRoot));

    // ---- tick 4: snapshot and archive; the writer is stopped (no process holds the world between commands)
    const snapshotFile = join(base, 'tick4.snapshot.json');
    const archiveDir = join(base, 'archive-tick4');
    const snap = await ok('snapshot', '--dir', W, '--out', snapshotFile);
    expect(snap).toMatchObject({ commitNo: '6', head: control.heads[6] });
    const arch = await ok('archive', '--dir', W, '--out', archiveDir);
    expect(arch).toMatchObject({ firstCommitNo: '0', lastCommitNo: '6', tick: '4', lastDelta: '1', logHead: control.heads[6]!.logHead });
    expect(arch['manifestDigest']).toMatch(/^[0-9a-f]{64}$/);
    expect((await mw('archive', '--dir', W, '--out', archiveDir)).exit).toBe(2); // a completed archive is never overwritten
    expect((await mw('snapshot', '--dir', W, '--out', snapshotFile)).exit).toBe(2);

    // ---- isolated restore into another directory
    const restored = await ok('restore', '--archive', archiveDir, '--into', R);
    expect(restored).toMatchObject({ worldId: created['worldId'], lineageId: created['lineageId'], commits: '7', head: control.heads[6] });
    // k1 re-sent with the identical body: the original receipt. Same key, different body: KEY_REUSED.
    const resent = await ok('submit', '--dir', R, '--as', 'pA', '--file', fK1);
    expect(resent).toEqual({ code: 'DUPLICATE', retryable: false, receipt: receiptK1AtTick4['receipt'] });
    const reused = await mw('submit', '--dir', R, '--as', 'pA', '--file', file('k1-other', k1().replace('"qty":"3"', '"qty":"4"')));
    expect(reused.exit).toBe(2);
    expect(reused.out).toEqual({ code: 'KEY_REUSED', retryable: false });
    // reservations, balances, acceptance order and head equal the original at the boundary
    const dumpR = await ok('inspect', '--dir', R);
    expect(dumpR['head']).toEqual(dump['head']);
    expect(dumpR['state']).toEqual(dump['state']);
    expect(dumpR['control']).toEqual(dump['control']);
    expect(pendingJobs(dumpR as never)).toEqual([{ jobId: 'j/1/1', dueTick: '5', enqueueSeq: '3' }]);

    // ---- ticks 5..6 on the original and on the isolated copy, with the same inputs
    for (const dir of [W, R]) {
      const t5 = await ok('step', '--dir', dir, '--count', '1');
      expect(t5).toMatchObject({ tickBefore: '4', tickAfter: '5', head: control.heads[7] });
      const at5 = await ok('inspect', '--dir', dir);
      expect(abg(at5 as never)).toBe('5/3/2'); // exactly 2 moved, only at tick 5
      expect(at5['head']).toMatchObject({ lastDelta: '2' });
      expect(rowsOf(at5 as never, 'order')[0]).toMatchObject({ orderId: 'o/1', status: 'completed', pc: '2', resultTick: '5', deltaSeqs: ['1', '2'] });
      expect(pendingJobs(at5 as never)).toEqual([]);
      const t6 = await ok('step', '--dir', dir, '--count', '1');
      expect(t6).toMatchObject({ tickBefore: '5', tickAfter: '6', head: control.heads[8] });
      const at6 = await ok('inspect', '--dir', dir);
      expect(abg(at6 as never)).toBe('5/3/2'); // tick 6: no gain, no loss
      expect(at6['head']).toMatchObject({ lastDelta: '2', stateRoot: at5['head'].stateRoot });
      expect(at6['state']).toEqual(at5['state']);
      expect(await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k1')).toMatchObject({
        receipt: { status: 'completed', pc: '2', resultTick: '5', deltaCount: '2' },
      });
      expect(await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k2')).toEqual(r2);
    }

    // ---- re-check: replay tick 6 from Genesis and from the tick-4 snapshot; verify the whole range
    for (const dir of [W, R]) {
      const [fromGenesis, fromSnapshot, verified, verifiedFromSnapshot] = await Promise.all([
        ok('replay', '--dir', dir, '--at-tick', '6'),
        ok('replay', '--dir', dir, '--at-tick', '6', '--from-snapshot', snapshotFile),
        ok('verify', '--dir', dir),
        ok('verify', '--dir', dir, '--from-snapshot', snapshotFile),
      ]);
      expect(fromGenesis).toMatchObject({ basis: 'genesis', startCommitNo: '0', appliedCommits: '8', commitNo: '8', head: control.heads[8] });
      expect(fromSnapshot).toMatchObject({ basis: 'snapshot', startCommitNo: '6', appliedCommits: '2', commitNo: '8', head: control.heads[8] });
      expect(verified).toMatchObject({ code: 'VERIFIED', ok: true, basis: 'genesis', verifiedCommits: '9', throughCommit: '8', head: control.heads[8], storedState: 'matches' });
      // a verification that starts at a snapshot says that it trusts everything before it
      expect(verifiedFromSnapshot).toMatchObject({ code: 'VERIFIED', basis: 'trusted-boundary', trustedBoundary: '6', verifiedCommits: '2' });
    }
    // the archive taken at tick 4 verifies on its own, too
    expect(await ok('verify', '--archive', archiveDir)).toMatchObject({ code: 'VERIFIED', verifiedCommits: '7', throughCommit: '6' });
    expect(await ok('replay', '--archive', archiveDir, '--at-tick', '4', '--from-snapshot', '6')).toMatchObject({ basis: 'snapshot', appliedCommits: '0' });

    // ---- every commit of both worlds: roots and log head equal the independent golden file and the uninterrupted control run
    for (const dir of [W, R]) {
      const each = await Promise.all(Array.from({ length: 9 }, (_, n) => ok('replay', '--dir', dir, '--at-commit', String(n))));
      each.forEach((r, n) => {
        expect(r['head'], `commit ${n}`).toMatchObject(goldenHead(n));
        expect(r['head'], `commit ${n}`).toEqual(control.heads[n]);
      });
    }
    const final = await ok('inspect', '--dir', R);
    expect({ A: '5', B: '3', G: '2' }).toEqual(GOLDEN.final.balances);
    expect(abg(final as never)).toBe('5/3/2');
    expect(rowsOf(final as never, 'order').map((o) => [o.orderId, o.status, o.pc, o.reason])).toEqual(
      Object.entries(GOLDEN.final.orders).map(([id, o]) => [id, o.status, o.pc, o.reason]),
    );
    // the past is reconstructed from history, not from the current rows
    const past = await ok('inspect', '--dir', W, '--at-commit', '2');
    expect(abg(past as never)).toBe('10/0/0');
    expect(past['head']).toEqual(control.heads[2]);
    // and the snapshot file is the restore point it claims to be
    expect(JSON.parse(readFileSync(snapshotFile, 'utf8'))).toMatchObject({ schema: 'mw-snapshot-v1', worldId: created['worldId'], commitNo: '6' });
  });
});
