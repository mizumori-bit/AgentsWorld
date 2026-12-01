import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DB_FILE, betterSqlite3Driver, openReader } from '@mw/store-sqlite';
import { faultyDriver } from '../../store-sqlite/test/faulty-driver.ts';
import { FakeClock, MAX_CONSECUTIVE_FAILURES } from '../src/index.ts';
import type { WorldEngine } from '../src/index.ts';
import { G1_PARAMS, K1_TEXT, K2_TEXT, initG1, onCleanup, openEngine, openView, req, transferCommand, WORLD } from './helpers.ts';

const UNAVAILABLE = { code: 'UNAVAILABLE', retryable: true };

function kinds(dir: string): string {
  const r = openReader(dir);
  try {
    // g = genesis, a = accept, t = tick
    return r
      .readCommits(0n, 9999n)
      .map((c) => c.record.kind.charAt(0))
      .join('');
  } finally {
    r.close();
  }
}

function hashes(dir: string, to: bigint): string[] {
  const r = openReader(dir);
  try {
    return r.readCommits(0n, to).map((c) => `${c.record.commitNo}:${c.hash}:${c.record.stateRoot}:${c.record.controlRoot}`);
  } finally {
    r.close();
  }
}

/** A world whose commits take a configurable amount of fake time. */
function slowWorld(costs: { accept: number; tick: number }): { dir: string; clock: FakeClock; engine: WorldEngine } {
  const clock = new FakeClock();
  let kind = '';
  const dir = initG1({
    params: {
      ...G1_PARAMS,
      balances: { A: '1000', B: '0', G: '0' },
      limits: { ...G1_PARAMS.limits, maxLiveOrdersPerPrincipal: '200', maxAdmissionsPerTick: '200' },
    },
  });
  const engine = openEngine(dir, {
    clock,
    driver: faultyDriver({
      onRun: (sql, params) => {
        if (sql.startsWith('INSERT INTO commit_log')) kind = String(params[1]);
        return false;
      },
      afterCommit: () => {
        clock.spend(kind === 'tick' ? costs.tick : costs.accept);
      },
    }),
  });
  return { dir, clock, engine };
}

describe('AC-03: the clock alone drives the world', () => {
  it('10 pulses give tick 10 with nothing else attached; a late command is evaluated at a later tick against the current state', async () => {
    const clock = new FakeClock();
    const dir = initG1();
    const engine = openEngine(dir, { clock });
    await engine.run({ intervalMs: 1000, port: false });
    expect(engine.status()).toMatchObject({ code: 'OK', running: true, intervalMs: 1000 });

    // No decision provider, no client, no network: ten pulses are ten ticks, completed synchronously inside advance().
    clock.advance(10_000);
    expect(engine.head()).toMatchObject({ tick: '10', commitNo: '10', lastAccept: '0' });
    expect(engine.status()).toMatchObject({ runner: { ticks: 10, failedPulses: 0, overruns: 0, maxLagMs: 0 } });

    // pA observes the world at tick 10 and decides to send 5 grain, believing A still holds 10 ...
    const view = openView(dir);
    const seen = view.observe({ worldId: WORLD, principalId: 'pA' });
    expect(seen).toMatchObject({ code: 'OK', tick: '10', actors: [{ actorId: 'A', balances: [{ resource: 'grain', qty: '10' }] }] });
    const past = hashes(dir, 10n);

    // ... but the answer is slow. Meanwhile another command moves 8 grain, and the world keeps ticking.
    expect(await engine.submit(req('pA', transferCommand('early', 'A', 'B', 8, 20)))).toMatchObject({
      code: 'ACCEPTED',
      receipt: { eligibleTick: '11' },
    });
    clock.advance(2000);
    expect(engine.head().tick).toBe('12');

    // The late command cannot name tick 10 or 11: it becomes eligible at the tick after its acceptance ...
    const late = await engine.submit(req('pA', transferCommand('late', 'A', 'B', 5, 20)));
    expect(late).toMatchObject({ code: 'ACCEPTED', receipt: { eligibleTick: '13', status: 'accepted' } });
    clock.advance(1000);
    // ... and is judged against the state of tick 13 (A holds 2), not the state its sender saw.
    expect(view.receipt({ worldId: WORLD, principalId: 'pA', key: 'late' })).toMatchObject({
      code: 'OK',
      receipt: { status: 'failed', reason: 'INSUFFICIENT', resultTick: '13', deltaCount: '0' },
    });
    expect(view.observe({ worldId: WORLD, principalId: 'pA' })).toMatchObject({
      tick: '13',
      actors: [{ balances: [{ resource: 'grain', qty: '2' }] }],
    });
    // the past is untouched
    expect(hashes(dir, 10n)).toEqual(past);
    await engine.stop();
    expect(engine.status()).toMatchObject({ running: false });
  });

  it('`step` and `tick` are refused while the runner owns the clock, and work again after stop', async () => {
    const clock = new FakeClock();
    const engine = openEngine(initG1(), { clock });
    await engine.run({ intervalMs: 1000, port: false });
    // refused before anything is attempted: BUSY (retryable), like any other writer contention
    const busy = { code: 'BUSY', retryable: true, reason: 'RUNNING' };
    expect(engine.step(3)).toEqual({ ...busy, ticks: '0', tickBefore: '0', tickAfter: '0' });
    expect(engine.tick()).toEqual(busy);
    await expect(engine.run({ port: false })).rejects.toMatchObject({ code: 'BUSY', retryable: true, reason: 'ALREADY_RUNNING' });
    clock.advance(2000);
    expect(engine.head().tick).toBe('2');
    await engine.stop();
    clock.advance(5000); // no runner: time passes, no ticks
    expect(engine.head().tick).toBe('2');
    expect(clock.pendingTimers).toBe(0);
    expect(engine.step(3)).toMatchObject({ code: 'TICKED', ticks: '3', head: { tick: '5' } });
  });
});

describe('pulses that are served late', () => {
  it('a stall of several periods yields exactly one tick; the lag is recorded; the period is re-armed, not caught up', async () => {
    const clock = new FakeClock();
    const dir = initG1();
    const engine = openEngine(dir, { clock });
    await engine.run({ intervalMs: 1000, port: false });
    clock.advance(1000);
    expect(engine.head().tick).toBe('1');

    clock.stall(3500); // the pulse due at 2000 is served at 4500; the pulses of 3000 and 4000 are gone
    expect(engine.head().tick).toBe('2');
    expect(engine.status()).toMatchObject({
      runner: { ticks: 2, overruns: 1, skippedPulses: 2, lastLagMs: 2500, maxLagMs: 2500 },
    });
    clock.advance(999); // re-armed one full period after the late tick: nothing before 5500
    expect(engine.head().tick).toBe('2');
    clock.advance(1);
    expect(engine.head().tick).toBe('3');
    expect(engine.status()).toMatchObject({ runner: { ticks: 3, overruns: 1, lastLagMs: 0, maxLagMs: 2500 } });
    clock.advance(3000);
    expect(engine.head().tick).toBe('6');

    await engine.stop();
    engine.close();
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.readOpsTicks().map((o) => [o.tick, o.lagMs])).toEqual([
      [1n, 0n],
      [2n, 2500n],
      [3n, 0n],
      [4n, 0n],
      [5n, 0n],
      [6n, 0n],
    ]);
  });

  it('ticks that take longer than the period run one at a time, each followed by a full period', async () => {
    const { clock, engine } = slowWorld({ accept: 0, tick: 1500 });
    await engine.run({ intervalMs: 1000, port: false });
    clock.advance(1000); // pulse at 1000, tick ends at 2500: the pulse of 2000 was missed → re-arm at 3500
    expect(engine.head().tick).toBe('1');
    expect(engine.status()).toMatchObject({ runner: { ticks: 1, overruns: 1, skippedPulses: 1 } });
    clock.advance(999);
    expect(engine.head().tick).toBe('1'); // no immediate second tick
    clock.advance(1);
    expect(engine.head().tick).toBe('2');
    clock.advance(10_000);
    // 2500 ms per round, never a burst: ticks at 1000, 3500, 6000, 8500, 11000, 13500
    expect(engine.head().tick).toBe('6');
    expect(engine.status()).toMatchObject({ runner: { ticks: 6, overruns: 6, maxLagMs: 0 } });
  });
});

describe('accepts between pulses', () => {
  it('a due tick waits for at most the accept in progress, and queued accepts are all served', async () => {
    const { dir, clock, engine } = slowWorld({ accept: 300, tick: 300 });
    await engine.run({ intervalMs: 1000, port: false });
    const answers = Array.from({ length: 14 }, (_, i) => engine.submit(req('pA', transferCommand(`q${i}`, 'A', 'B', 1, 99))));
    expect(engine.status()).toMatchObject({ queueLength: 14 });
    const results = await Promise.all(answers);
    await engine.whenIdle();
    expect(results.map((r) => r.code)).toEqual(Array.from({ length: 14 }, () => 'ACCEPTED'));
    expect(results.map((r) => (r.code === 'ACCEPTED' ? r.receipt.acceptSeq : ''))).toEqual(
      Array.from({ length: 14 }, (_, i) => String(i + 1)),
    ); // served in arrival order
    // The fake clock moved only through the commits (300 ms each); deadlines at 1000, 2000, 3000, 4000, 5000:
    //   a a a a →1200  T(lag 200) →1500   a a →2100  T(100) →2400   a a →3000  T(0) →3300
    //   a a a →4200  T(200) →4500   a a →5100  T(100) →5400   a →5700
    const sequence = kinds(dir);
    expect(sequence).toBe('g' + 'aaaat' + 'aat' + 'aat' + 'aaat' + 'aat' + 'a');
    expect(clock.now()).toBe(5700);
    const status = engine.status();
    expect(status).toMatchObject({ code: 'OK', queueLength: 0, accepts: 14 });
    // never later than one accept (300 ms) after its deadline, and no tick was skipped or doubled
    expect(status.code === 'OK' && status.runner).toMatchObject({ ticks: 5, overruns: 0, skippedPulses: 0, failedPulses: 0, maxLagMs: 200 });
    expect(sequence).not.toMatch(/tt/);
  });

  it('accepts are not starved by ticks that overrun: every re-armed period serves the queue', async () => {
    const { dir, clock, engine } = slowWorld({ accept: 300, tick: 1500 });
    await engine.run({ intervalMs: 1000, port: false });
    const answers = Array.from({ length: 20 }, (_, i) => engine.submit(req('pA', transferCommand(`q${i}`, 'A', 'B', 1, 99))));
    const results = await Promise.all(answers);
    expect(results.every((r) => r.code === 'ACCEPTED')).toBe(true);
    const sequence = kinds(dir).slice(1);
    // between two ticks the queue always got at least three accepts in, and a tick never ran twice in a row
    const runs = sequence.split('t');
    expect(runs.length).toBeGreaterThan(3);
    for (const run of runs.slice(0, -1)) expect(run.length).toBeGreaterThanOrEqual(3);
    expect(sequence.replaceAll('t', '').length).toBe(20);
    const status = engine.status();
    expect(status.code === 'OK' && status.runner !== null && status.runner.maxLagMs).toBeLessThanOrEqual(300);
    expect(clock.now()).toBeGreaterThan(0);
  });

  it('the same key sent twice at once is accepted once: one acceptSeq, one duplicate', async () => {
    const clock = new FakeClock();
    const engine = openEngine(initG1(), { clock });
    await engine.run({ intervalMs: 1000, port: false });
    const [a, b, c] = await Promise.all([
      engine.submit(req('pA', K1_TEXT)),
      engine.submit(req('pA', K1_TEXT)),
      engine.submit(req('pA', K1_TEXT.replace('"qty":"3"', '"qty":"4"'))),
    ]);
    expect(a).toMatchObject({ code: 'ACCEPTED', receipt: { acceptSeq: '1' } });
    expect(b).toMatchObject({ code: 'DUPLICATE', receipt: { acceptSeq: '1' } });
    expect(c).toEqual({ code: 'KEY_REUSED', retryable: false });
    expect(engine.head()).toMatchObject({ commitNo: '1', lastAccept: '1' });
    // a synchronous accept is allowed while running; a due tick still goes first
    clock.spend(1000);
    expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { status: 'waiting', pc: '1' } });
    expect(engine.head().tick).toBe('1');
  });

  it('the accept queue is bounded (spec §5.6): beyond the limit, BUSY at once without retryAfterTick', async () => {
    const clock = new FakeClock();
    const engine = openEngine(initG1(), { clock });
    await engine.run({ intervalMs: 1000, port: false, maxQueue: 3 });
    const answers = Array.from({ length: 5 }, (_, i) => engine.submit(req('pA', transferCommand(`q${i}`, 'A', 'B', 1, 99))));
    expect(engine.status()).toMatchObject({ queueLength: 3, queueLimit: 3 });
    const results = await Promise.all(answers);
    expect(results.map((r) => r.code)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'BUSY', 'BUSY']);
    expect(results[3]).toEqual({ code: 'BUSY', retryable: true, reason: 'QUEUE_FULL' });
    expect(engine.head()).toMatchObject({ lastAccept: '3' }); // the refused ones left no trace
    // once the queue drained there is room again, and the refused request can simply be re-sent
    expect(await engine.submit(req('pA', transferCommand('q3', 'A', 'B', 1, 99)))).toMatchObject({ code: 'ACCEPTED', receipt: { acceptSeq: '4' } });
  });

  it('the default limit is 64 queued requests', async () => {
    const engine = openEngine(initG1(), { clock: new FakeClock() });
    await engine.run({ intervalMs: 1000, port: false });
    const answers = Array.from({ length: 70 }, (_, i) => engine.submit(req('pNobody', transferCommand(`n${i}`, 'A', 'B', 1, 99))));
    expect(engine.status()).toMatchObject({ queueLength: 64, queueLimit: 64 });
    const codes = (await Promise.all(answers)).map((r) => r.code);
    expect(codes.filter((c) => c === 'NOT_AVAILABLE').length).toBe(64);
    expect(codes.slice(64)).toEqual(Array.from({ length: 6 }, () => 'BUSY'));
  });

  it('stop answers what is still queued with UNAVAILABLE and leaves nothing armed', async () => {
    const clock = new FakeClock();
    const engine = openEngine(initG1(), { clock });
    await engine.run({ intervalMs: 1000, port: false });
    const pending = [engine.submit(req('pA', K1_TEXT)), engine.submit(req('pA', K1_TEXT))];
    await engine.stop();
    expect(await Promise.all(pending)).toEqual([UNAVAILABLE, UNAVAILABLE]);
    expect(clock.pendingTimers).toBe(0);
    expect(engine.head().commitNo).toBe('0');
    // without a runner, submit is served at once
    expect(await engine.submit(req('pA', K1_TEXT))).toMatchObject({ code: 'ACCEPTED' });
  });
});

describe('pulses that cannot commit', () => {
  it(`after ${MAX_CONSECUTIVE_FAILURES} consecutive failed commits the runner stops pulsing (safe stop)`, async () => {
    const clock = new FakeClock();
    let broken = false;
    const dir = initG1();
    const engine = openEngine(dir, { clock, driver: faultyDriver({ onCommit: () => (broken ? 'before' : null) }) });
    await engine.run({ intervalMs: 1000, port: false });
    clock.advance(2000);
    broken = true;
    clock.advance(3000);
    expect(engine.status()).toMatchObject({ head: { tick: '2' }, running: true, halted: false, runner: { ticks: 2, failedPulses: 3, halted: false } });
    broken = false; // a transient failure heals: the very next pulse ticks
    clock.advance(1000);
    expect(engine.status()).toMatchObject({ head: { tick: '3' }, runner: { ticks: 3, halted: false } });
    broken = true;
    clock.advance(60_000);
    expect(engine.status()).toMatchObject({
      head: { tick: '3' },
      runner: { ticks: 3, failedPulses: 3 + MAX_CONSECUTIVE_FAILURES, halted: true },
    });
    expect(clock.pendingTimers).toBe(0);
    expect(await engine.submit(req('pA', K1_TEXT))).toEqual(UNAVAILABLE);
    broken = false;
    clock.advance(60_000);
    expect(engine.head().tick).toBe('3'); // halted means halted, until an operator restarts the runner
    await engine.stop();
    await engine.run({ intervalMs: 1000, port: false });
    clock.advance(1000);
    expect(engine.head().tick).toBe('4');
    const r = openReader(dir);
    onCleanup(() => r.close());
    expect(r.loadState().head()).toEqual(engine.head());
  });

  it('a halted runner is unambiguous: status says so, nothing is queued or accepted, the owner is told once', async () => {
    const clock = new FakeClock();
    let tickBroken = false;
    let kind = '';
    const dir = initG1();
    const engine = openEngine(dir, {
      clock,
      driver: faultyDriver({
        onRun: (sql, params) => {
          if (sql.startsWith('INSERT INTO commit_log')) kind = String(params[1]);
          return false;
        },
        // only tick commits fail: accepts would still work, which is exactly what must not happen once halted
        onCommit: () => (tickBroken && kind === 'tick' ? 'before' : null),
      }),
    });
    const halts: unknown[] = [];
    await engine.run({ intervalMs: 1000, port: false, onHalt: (halt) => halts.push(halt) });
    clock.advance(1000);
    tickBroken = true;
    // requests that are waiting in the queue when the runner halts are answered, not left hanging or executed later
    const waiting = [engine.submit(req('pA', K1_TEXT)), engine.submit(req('pA', K2_TEXT))];
    clock.advance(MAX_CONSECUTIVE_FAILURES * 1000);
    expect(await Promise.all(waiting)).toEqual([UNAVAILABLE, UNAVAILABLE]);
    expect(halts).toEqual([{ code: 'UNAVAILABLE', retryable: true, reason: 'COMMIT_FAILURES' }]);
    expect(engine.status()).toMatchObject({
      code: 'OK',
      running: false,
      halted: true,
      halt: { code: 'UNAVAILABLE', retryable: true, reason: 'COMMIT_FAILURES' },
      queueLength: 0,
      runner: { halted: true },
    });
    // the disk is fine again, but a halted world takes nothing until it is restarted: answered at once, never queued
    tickBroken = false;
    const before = engine.head();
    expect(await engine.submit(req('pA', K1_TEXT))).toEqual(UNAVAILABLE);
    expect(engine.accept(req('pA', K1_TEXT))).toEqual(UNAVAILABLE);
    expect(engine.tick()).toEqual(UNAVAILABLE);
    expect(engine.step(1)).toEqual({ ...UNAVAILABLE, ticks: '0', tickBefore: '1', tickAfter: '1' });
    expect(engine.status()).toMatchObject({ queueLength: 0, accepts: 0 });
    expect(engine.head()).toEqual(before);
    clock.advance(10_000);
    expect(halts.length).toBe(1);
    // an operator restart (stop + run) clears the halt
    await engine.stop();
    expect(engine.status()).toMatchObject({ running: false, halted: false, halt: null });
    await engine.run({ intervalMs: 1000, port: false });
    expect(await engine.submit(req('pA', K1_TEXT))).toMatchObject({ code: 'ACCEPTED' });
    clock.advance(1000);
    expect(engine.head()).toMatchObject({ tick: '2', lastDelta: '1' });
  });

  it('a fatal code halts the runner at once and is what every later request gets', async () => {
    const clock = new FakeClock();
    const dir = initG1();
    const engine = openEngine(dir, { clock });
    const halts: unknown[] = [];
    await engine.run({ intervalMs: 1000, port: false, onHalt: (halt) => halts.push(halt) });
    clock.advance(1000);
    // the stored clock row is changed behind the writer's back: the next tick's before-image does not match
    const conn = betterSqlite3Driver.open(join(dir, DB_FILE), { readOnly: false, mustExist: true, busyTimeoutMs: 1000 });
    conn.prepare('UPDATE "row" SET v = ? WHERE tbl = ?').run('{"tick":"77"}', 'clock');
    conn.close();
    clock.advance(1000);
    const fatal = { code: 'CORRUPT_HISTORY', retryable: false };
    expect(halts).toEqual([{ ...fatal, reason: 'CORRUPT_HISTORY' }]);
    expect(engine.status()).toMatchObject({ running: false, halted: true, halt: { ...fatal, reason: 'CORRUPT_HISTORY' } });
    expect(await engine.submit(req('pA', K1_TEXT))).toEqual(fatal);
    expect(clock.pendingTimers).toBe(0);
  });

  it('a closed season stops ticks but not the process', async () => {
    const end = Date.UTC(2027, 2, 1);
    const clock = new FakeClock({ wall: end - 2500 });
    const engine = openEngine(initG1({ season: { endsAt: '2027-03-01T00:00:00Z' } }), { clock });
    await engine.run({ intervalMs: 1000, port: false });
    clock.advance(10_000);
    expect(engine.status()).toMatchObject({ closed: true, head: { tick: '2' }, runner: { ticks: 2, failedPulses: 8, halted: false } });
    expect(await engine.submit(req('pA', K1_TEXT))).toEqual({ code: 'WORLD_CLOSED', retryable: false });
  });
});
