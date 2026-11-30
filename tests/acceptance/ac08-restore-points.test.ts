// AC-08: restore points. A command accepted after tick 4 was committed and before tick 5
// is in the latest commit, but not in "the end of tick 4".
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { abg, commandFiles, controlRun, k1, k2, mw, ok, pendingJobs, rowsOf, tempDir, transferCommand } from './helpers.ts';

const K3 = transferCommand('k3', 'A', 'G', 1, 9);
// control: the same inputs applied by @mw/core alone, without any stop
const control = controlRun([{ accept: ['pA', k1()] }, { accept: ['pA', k2()] }, { tick: 4 }, { accept: ['pA', K3] }, { tick: 2 }]);

describe('AC-08: atTick(4) versus the latest commit', () => {
  it('atTick(4) has no trace of the late command; the latest-commit restore holds exactly one new pending unit; tick 5 runs old then new', async () => {
    const base = tempDir();
    const W = join(base, 'world');
    const file = commandFiles();
    await ok('init', '--fixture', 'G1', '--dir', W);
    await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k1', k1()));
    await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k2', k2()));
    await ok('step', '--dir', W, '--count', '4');
    // tick 4 is committed; a new request arrives before tick 5, then the writer stops
    const late = await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k3', K3));
    expect(late).toMatchObject({ code: 'ACCEPTED', receipt: { acceptSeq: '3', eligibleTick: '5', orderId: 'o/3' } });
    const archiveDir = join(base, 'archive');
    expect(await ok('archive', '--dir', W, '--out', archiveDir)).toMatchObject({ lastCommitNo: '7', tick: '4' });

    // ---- atTick(4): the end of the commit that established tick 4. The late command is not there.
    const atTick4 = await ok('replay', '--dir', W, '--at-tick', '4');
    expect(atTick4).toMatchObject({ commitNo: '6', head: control.heads[6] });
    const dumpAtTick4 = await ok('inspect', '--dir', W, '--at-commit', atTick4['commitNo']);
    expect(rowsOf(dumpAtTick4 as never, 'inbox').map((r) => r.key)).toEqual(['k1', 'k2']);
    expect(rowsOf(dumpAtTick4 as never, 'order').map((o) => o.orderId)).toEqual(['o/1', 'o/2']);
    expect(pendingJobs(dumpAtTick4 as never)).toEqual([{ jobId: 'j/1/1', dueTick: '5', enqueueSeq: '3' }]);
    expect(JSON.stringify(dumpAtTick4)).not.toContain('k3');
    expect(dumpAtTick4['head']).toMatchObject({ lastAccept: '2' });
    // a backup that must include what was accepted after T has to be named by commit number
    const atCommit7 = await ok('replay', '--dir', W, '--at-commit', '7');
    expect(atCommit7).toMatchObject({ commitNo: '7', head: control.heads[7] });
    expect(atCommit7['head'].tick).toBe('4'); // still tick 4: an accept commit does not move the clock

    // ---- the latest-commit restore: exactly one accepted-but-unexecuted unit
    const R = join(base, 'restored');
    expect(await ok('restore', '--archive', archiveDir, '--into', R)).toMatchObject({ commits: '8', head: control.heads[7] });
    const dumpLatest = await ok('inspect', '--dir', R);
    expect(rowsOf(dumpLatest as never, 'order').filter((o) => o.status === 'pending')).toMatchObject([{ orderId: 'o/3', pc: '0' }]);
    expect(rowsOf(dumpLatest as never, 'inbox').map((r) => r.key)).toEqual(['k1', 'k2', 'k3']);
    expect(pendingJobs(dumpLatest as never)).toEqual([
      { jobId: 'j/1/1', dueTick: '5', enqueueSeq: '3' },
      { jobId: 'j/3/0', dueTick: '5', enqueueSeq: '4' },
    ]);

    // ---- both points agree on the past: same resources
    expect(abg(dumpAtTick4 as never)).toBe('7/3/0');
    expect(abg(dumpLatest as never)).toBe('7/3/0');
    expect(dumpLatest['state']).toEqual(dumpAtTick4['state']);

    // ---- tick 5, on the original and on the restored copy: the old reservation first (enqueueSeq 3), then the new command (4)
    for (const dir of [W, R]) {
      expect(await ok('step', '--dir', dir, '--count', '1')).toMatchObject({ tickAfter: '5', head: control.heads[8] });
      const at5 = await ok('inspect', '--dir', dir);
      // delta sequence numbers are handed out in execution order
      expect(rowsOf(at5 as never, 'order').map((o) => [o.orderId, o.status, o.deltaSeqs])).toEqual([
        ['o/1', 'completed', ['1', '2']],
        ['o/2', 'failed', []],
        ['o/3', 'completed', ['3']],
      ]);
      expect(abg(at5 as never)).toBe('4/3/3'); // 2 to G by the old reservation, then 1 to G by the new command
      expect(pendingJobs(at5 as never)).toEqual([]);
    }
    // the same log head as the uninterrupted control run means the same execution order inside the tick
    const tick5 = control.commits[8]!.record;
    expect(tick5.executed.map((e) => e.jobId)).toEqual(['j/1/1', 'j/3/0']);
    expect((await mw('verify', '--dir', R)).out).toMatchObject({ code: 'VERIFIED', verifiedCommits: '9' });
    // a tick that no recorded commit established is outside the range
    const beyond = await mw('replay', '--dir', W, '--at-tick', '9');
    expect(beyond.exit).toBe(2);
    expect(beyond.out).toMatchObject({ code: 'INVALID_DECLARATION', reason: 'OUT_OF_RANGE' });
  });
});
