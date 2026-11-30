// `mw run`: a world on its own real-time clock in one process, used from other processes.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
    expect(a.out['receipt'].acceptSeq).toBe('1');
    const eligible = Number(a.out['receipt'].eligibleTick);
    expect(eligible).toBeGreaterThan(t0); // evaluated at a tick after the one that had been observed
    expect((await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2('1000000'))))['receipt']).toMatchObject({ acceptSeq: '2' });
    const done = await eventually(async () => {
      const r = await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k1');
      if (r['receipt'].status !== 'completed') throw new Error(`k1 is ${String(r['receipt'].status)}`);
      return r['receipt'];
    }, 20_000);
    expect(done).toMatchObject({ pc: '2', deltaCount: '2', resultTick: String(eligible + 4) });
    expect(await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k2')).toMatchObject({ receipt: { status: 'failed', reason: 'INSUFFICIENT' } });
    expect((await ok('observe', '--dir', dir, '--as', 'pA'))['actors'][0].balances).toEqual([{ resource: 'grain', qty: '5' }]);

    // ---- step is never forwarded: exit 3, with the tick as last seen
    const stepped = await mw('step', '--dir', dir, '--count', '1');
    expect(stepped.exit).toBe(3);
    expect(stepped.out).toMatchObject({ code: 'UNAVAILABLE', retryable: true, ticks: '0' });
    expect(Number(stepped.out['tickBefore'])).toBeGreaterThanOrEqual(eligible);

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
    expect(second.out).toMatchObject({ code: 'UNAVAILABLE', retryable: true, reason: 'WRITER_LOCKED' });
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
});
