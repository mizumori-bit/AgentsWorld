// `mw run`: a world on its own real-time clock in one process, used from other processes.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { betterSqlite3Driver } from '@mw/store-sqlite';
import { commandFiles, eventually, k1, k2, mw, mwSpawn, ok, tempDir } from './helpers.ts';

describe('mw run (real clock, separate processes)', () => {
  it('ticks advance without any submit; submit is forwarded and executes; step is refused; metrics is live; a second run fails; a killed run leaves a sound world', async () => {
    const dir = join(tempDir(), 'world');
    const file = commandFiles();
    const created = await ok('init', '--fixture', 'G1', '--dir', dir);

    const running = mwSpawn('run', '--dir', dir, '--interval-ms', '50');
    const started = JSON.parse(await running.waitForLine((l) => l.startsWith('{'))) as Record<string, any>;
    expect(started).toMatchObject({ code: 'OK', retryable: false, running: true, worldId: created['worldId'], intervalMs: 50, head: { tick: '0' } });
    expect(typeof started['pid']).toBe('number');

    // ---- the clock alone moves the world: nobody submits anything
    const tickOf = async (): Promise<number> => Number((await ok('observe', '--dir', dir, '--as', 'pA'))['tick']);
    const t0 = await eventually(async () => {
      const t = await tickOf();
      if (t < 3) throw new Error(`tick ${t}`);
      return t;
    }, 20_000);
    expect(t0).toBeGreaterThanOrEqual(3);
    expect((await ok('inspect', '--dir', dir))['head']).toMatchObject({ lastAccept: '0', lastDelta: '0' });

    // ---- submit from another process: forwarded through the request port, accepted once, executed by the runner
    const fK1 = file('k1', k1('1000000'));
    const [a, b] = await Promise.all([mw('submit', '--dir', dir, '--as', 'pA', '--file', fK1), mw('submit', '--dir', dir, '--as', 'pA', '--file', fK1)]);
    expect([a.out['code'], b.out['code']].sort()).toEqual(['ACCEPTED', 'DUPLICATE']);
    expect([a.exit, b.exit]).toEqual([0, 0]);
    expect(a.out['receipt'].principalSeq).toBe('1');
    const eligible = Number(a.out['receipt'].eligibleTick);
    expect(eligible).toBeGreaterThan(t0); // evaluated at a tick after the one that had been observed
    expect((await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2('1000000'))))['receipt']).toMatchObject({ principalSeq: '2' });
    const done = await eventually(async () => {
      const r = await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k1');
      if (r['receipt'].status !== 'completed') throw new Error(`k1 is ${String(r['receipt'].status)}`);
      return r['receipt'];
    }, 20_000);
    expect(done).toMatchObject({ pc: '2', deltaCount: '2', resultTick: String(eligible + 4) });
    expect(await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k2')).toMatchObject({ receipt: { status: 'failed', reason: 'INSUFFICIENT' } });
    expect((await ok('observe', '--dir', dir, '--as', 'pA'))['actors'][0].balances).toEqual([{ resource: 'grain', qty: '5' }]);

    // ---- step is never forwarded: writer-lock contention, BUSY (exit 3), with the tick as last seen
    const stepped = await mw('step', '--dir', dir, '--count', '1');
    expect(stepped.exit).toBe(3);
    expect(stepped.out).toMatchObject({ code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED', ticks: '0' });
    expect(Number(stepped.out['tickBefore'])).toBeGreaterThanOrEqual(eligible);

    // ---- a command over maxCommandBytes is the same request error as on a stopped world, not "unavailable"
    const big = file('big', `{"schema":"command-v1","key":"big","pad":"${'x'.repeat(900_000)}"}`);
    const oversized = await mw('submit', '--dir', dir, '--as', 'pA', '--file', big);
    expect({ exit: oversized.exit, out: oversized.out }).toEqual({
      exit: 2,
      out: { code: 'INVALID_DECLARATION', retryable: false, detail: 'raw body exceeds maxCommandBytes' },
    });

    // ---- metrics: stored figures plus the live status of the running process
    const m = await ok('metrics', '--dir', dir);
    expect(m['live']).toMatchObject({ code: 'OK', running: true, intervalMs: 50, accepts: 2, runner: { halted: false } });
    expect(m['live'].runner.ticks).toBeGreaterThan(5);
    expect(m['ticks'].ticks).toBeGreaterThan(5);
    expect(m['ticks'].lagMs.samples).toBe(m['ticks'].ticks); // every real-time tick recorded its lag
    expect(m['counts']).toMatchObject({ deltas: '2' });
    expect(m['bytes'].db).toBeGreaterThan(0);

    // ---- a second run on the same directory fails to start
    const second = await mw('run', '--dir', dir, '--interval-ms', '50');
    expect(second.exit).toBe(3);
    expect(second.out).toMatchObject({ code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED' });
    expect(running.lines.length).toBe(1); // `run` printed its one document and nothing else

    // ---- terminate the runner (no shutdown code runs) and reopen
    await running.kill();
    const verified = await eventually(async () => ok('verify', '--dir', dir), 10_000);
    expect(verified).toMatchObject({ code: 'VERIFIED', basis: 'genesis', storedState: 'matches' });
    const after = await eventually(async () => {
      const r = await mw('step', '--dir', dir, '--count', '1');
      if (r.exit !== 0) throw new Error(r.stdout);
      return r.out;
    }, 10_000);
    expect(Number(after['tickAfter'])).toBe(Number(after['tickBefore']) + 1);
    expect((await ok('metrics', '--dir', dir))['live']).toBeNull();
    expect(await ok('submit', '--dir', dir, '--as', 'pA', '--file', fK1)).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'completed' } });
  });

  it('a runner that halts ends the process with one JSON reason and a non-zero exit, releasing the world', async () => {
    const dir = join(tempDir(), 'world');
    await ok('init', '--fixture', 'G1', '--dir', dir);
    const running = mwSpawn('run', '--dir', dir, '--interval-ms', '50');
    await running.waitForLine((l) => l.includes('"running":true'));
    for (let t = 0; t < 2; t = Number((await ok('observe', '--dir', dir, '--as', 'pA'))['tick'])) {
      await new Promise((r) => setTimeout(r, 50));
    }
    // the stored clock row is changed behind the writer's back: its next tick cannot commit on top of it
    const conn = betterSqlite3Driver.open(join(dir, 'world.db'), { readOnly: false, mustExist: true, busyTimeoutMs: 5000 });
    conn.prepare('UPDATE "row" SET v = ? WHERE tbl = ?').run('{"id":"clock","tick":"777"}', 'clock');
    conn.close();
    const exit = await Promise.race([running.exited(), new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
    expect(exit, 'mw run kept running after its runner halted').not.toBeNull();
    expect(exit?.code).toBe(4);
    expect(running.lines.length).toBe(2); // the start-up document, then the reason
    const reason = JSON.parse(running.lines[1]!) as Record<string, any>;
    expect(reason).toMatchObject({ code: 'CORRUPT_HISTORY', retryable: false, reason: 'HALTED', running: false, halt: { code: 'CORRUPT_HISTORY', reason: 'CORRUPT_HISTORY' } });
    expect(Number(reason['head'].tick)).toBeGreaterThanOrEqual(2);
    // the lock went with the process: the world is refused as corrupt, not as locked
    const after = await mw('step', '--dir', dir, '--count', '1');
    expect({ exit: after.exit, code: after.out['code'] }).toEqual({ exit: 4, code: 'CORRUPT_HISTORY' });
  });
});
