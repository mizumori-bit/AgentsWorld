// Tests that need real processes: crashes at every fault point (AC-09), the
// writer lock and request port across processes, readers beside a busy writer (AC-04).
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { DB_FILE, FAULT_POINTS, openReader } from '@mw/store-sqlite';
import type { FaultPoint } from '@mw/store-sqlite';
import { EngineError, WorldEngine, statusViaPort, stepWorld, submitToWorld, submitViaPort } from '../src/index.ts';
import {
  BASELINE_STEPS,
  K1_TEXT,
  K2_TEXT,
  SLOW_TEST_TIMEOUT_MS,
  WORLD,
  WORLD_CHILD,
  controlRun,
  eventually,
  initG1,
  onCleanup,
  openView,
  req,
  spawnTs,
  tempDir,
} from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const UNAVAILABLE = { code: 'UNAVAILABLE', retryable: true };
/** The §7 commands with a far expiry: a world on a real clock is well past tick 9 by the time a test talks to it. */
const K1_LONG = K1_TEXT.replace('"expiresTick":"9"', '"expiresTick":"100000"');
const K2_LONG = K2_TEXT.replace('"expiresTick":"9"', '"expiresTick":"100000"');

/** What the baseline child prints when it acknowledges the operation that produced commit n. */
const ACK_OF_COMMIT = ['', 'accept k1 ACCEPTED 1', 'accept k2 ACCEPTED 2', 'tick 1', 'tick 2', 'tick 3', 'tick 4', 'tick 5', 'tick 6'];

// every test here drives child processes: they get the slow-test timeout, not the 60 s default
describe('AC-09: the writer process is killed inside a commit', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  // commit 1 = accept k1; commit 3 = tick 1 (balance rows, a delta, job/order rows); commit 7 = tick 5 (the scheduled stage)
  const targets = [1, 3, 7];
  for (const commitNo of targets) {
    for (const point of FAULT_POINTS) {
      it(`${point}@${commitNo}`, async () => {
        const dir = initG1();
        const child = spawnTs(WORLD_CHILD, ['baseline', dir], { MW_FAULT: `${point}@${commitNo}` });
        const exit = await child.exited();
        expect(exit.code === 0, `child should have been killed; stderr=${child.stderr()}`).toBe(false);
        expect(child.stderr()).toContain(`MW_FAULT ${point}@${commitNo}`);
        // everything before the interrupted commit was acknowledged; the interrupted one never was
        expect(child.lines).toEqual(['start commitNo=0', ...ACK_OF_COMMIT.slice(1, commitNo)]);

        // --- after the crash: the database opens and sits exactly on one side of the interrupted commit
        const landed = (point satisfies FaultPoint) === 'after-commit' ? commitNo : commitNo - 1;
        const reader = await eventually(() => openReader(dir));
        onCleanup(() => reader.close());
        const state = reader.loadState(); // recomputes both roots from the rows and compares them with the head
        expect(state.head()).toEqual(control.heads[landed]);
        expect(state.recomputeRoots()).toEqual({
          stateRoot: control.heads[landed]!.stateRoot,
          controlRoot: control.heads[landed]!.controlRoot,
        });
        expect(canonicalize(state.dump())).toBe(canonicalize(control.states[landed]!.dump())); // no half-applied balances
        const deltasAt = BigInt(control.heads[landed]!.lastDelta);
        expect(reader.integrity()).toMatchObject({
          sqlite: 'ok',
          foreignKeyViolations: 0n,
          commitCount: BigInt(landed + 1),
          maxCommitNo: BigInt(landed),
          deltaCount: deltasAt,
          maxDeltaSeq: deltasAt === 0n ? null : deltasAt,
          orphanDeltas: 0n,
          commitColumnMismatches: 0n,
          deltaColumnMismatches: 0n,
        });
        expect(reader.readCommits(0n, 99n).map((c) => c.hash)).toEqual(control.commits.slice(0, landed + 1).map((c) => c.hash));
        reader.close();

        // --- restart: re-run the whole sequence. Confirmed work is not repeated, unconfirmed work completes.
        const again = spawnTs(WORLD_CHILD, ['baseline', dir]);
        expect((await again.exited()).code, again.stderr()).toBe(0);
        const expectAccept = (key: string, seq: number, commit: number): string =>
          `accept ${key} ${landed >= commit ? 'DUPLICATE' : 'ACCEPTED'} ${seq}`;
        const tickAtCrash = Number(control.heads[landed]!.tick);
        expect(again.lines).toEqual([
          `start commitNo=${landed}`,
          expectAccept('k1', 1, 1),
          expectAccept('k2', 2, 2),
          ...Array.from({ length: 6 - tickAtCrash }, (_, i) => `tick ${tickAtCrash + 1 + i}`),
          'done',
        ]);

        // --- the completed history is the uninterrupted one, commit by commit
        const final = openReader(dir);
        onCleanup(() => final.close());
        expect(final.loadState().head()).toEqual(control.heads[8]);
        expect(final.readCommits(0n, 99n).map((c) => c.hash)).toEqual(control.commits.map((c) => c.hash));
        expect(final.integrity()).toMatchObject({ commitCount: 9n, deltaCount: 2n, orphanDeltas: 0n, sqlite: 'ok' });
        final.close();

        // --- and re-sending everything once more changes nothing
        const engine = WorldEngine.open(dir, { fault: null });
        onCleanup(() => engine.close());
        expect(engine.accept(req('pA', K1_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '1', deltaCount: '2' } });
        expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({ code: 'DUPLICATE', receipt: { principalSeq: '2', deltaCount: '0' } });
        expect(engine.head()).toEqual(control.heads[8]);
      });
    }
  }
});

describe('AC-09: the process is killed while creating the world', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  for (const point of FAULT_POINTS) {
    it(`${point}@0`, async () => {
      const dir = tempDir();
      const child = spawnTs(WORLD_CHILD, ['init', dir], { MW_FAULT: `${point}@0` });
      expect((await child.exited()).code === 0).toBe(false);
      expect(child.stderr()).toContain(`MW_FAULT ${point}@0`);
      expect(child.lines).toEqual([]);
      // A world is published by one rename after it is complete, so none of the fault points leaves one behind:
      // even after-commit dies before the rename. The directory is not a world, and nothing can be opened in it.
      expect(existsSync(join(dir, DB_FILE))).toBe(false);
      await eventually(() => {
        try {
          WorldEngine.open(dir, { fault: null }).close();
        } catch (e) {
          if (e instanceof EngineError && e.reason === 'NO_WORLD') return;
          throw e;
        }
        throw new Error('a half-created world was opened');
      });
      // creating it again succeeds (the leftovers of the killed attempt are discarded) and gives the same genesis
      const again = spawnTs(WORLD_CHILD, ['init', dir]);
      expect((await again.exited()).code, again.stderr()).toBe(0);
      expect(again.lines).toEqual([`created ${control.heads[0]!.logHead}`]);
      expect(readdirSync(dir).filter((f) => f.includes('.init'))).toEqual([]);
      const engine = WorldEngine.open(dir, { fault: null });
      onCleanup(() => engine.close());
      expect(engine.head()).toEqual(control.heads[0]);
      expect(engine.worldId).toBe(WORLD);
    });
  }
});

describe('writer exclusivity and the request port across processes', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('a running world: submit is forwarded and executes, step is UNAVAILABLE, a second writer cannot start; killing it frees the world', async () => {
    const dir = initG1();
    const child = spawnTs(WORLD_CHILD, ['run', dir, '40']);
    await child.waitForLine((l) => l === 'ready');

    // a second writer on the same world fails to start, in this process ...
    let refused: unknown;
    try {
      WorldEngine.open(dir, { fault: null });
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(EngineError);
    expect(refused).toMatchObject({ code: 'BUSY', reason: 'WRITER_LOCKED', retryable: true });
    // ... and in another one
    const rival = spawnTs(WORLD_CHILD, ['run', dir, '40']);
    expect((await rival.exited()).code === 0).toBe(false);
    expect(rival.stderr()).toContain('WRITER_LOCKED');

    // `step` while running: writer-lock contention
    expect(await stepWorld(dir, 1, { fault: null })).toMatchObject({ code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED', ticks: '0' });

    // `submit` while running: the lock is taken, so the command goes through the port — two callers at once, same key
    const [a, b] = await Promise.all([
      submitToWorld(dir, req('pA', utf8(K1_LONG)), { fault: null }),
      submitToWorld(dir, req('pA', utf8(K1_LONG)), { fault: null }),
    ]);
    expect([a.code, b.code].sort()).toEqual(['ACCEPTED', 'DUPLICATE']);
    expect(a).toMatchObject({ receipt: { principalSeq: '1' } });
    expect(b).toMatchObject({ receipt: { principalSeq: '1' } });
    const acceptedAtTick = 'receipt' in a ? Number(a.receipt.eligibleTick) - 1 : -1;
    expect(await submitViaPort(dir, req('pA', utf8(K2_LONG)))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });

    // ... and executes on the following pulses of the child's own clock
    const view = openView(dir);
    const done = await eventually(() => {
      const r = view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k1' });
      if (r.code !== 'OK' || r.receipt.status !== 'completed') throw new Error(`not yet: ${JSON.stringify(r)}`);
      return r.receipt;
    }, 20_000);
    expect(done).toMatchObject({ pc: '2', deltaCount: '2' });
    expect(Number(done.resultTick)).toBe(acceptedAtTick + 5);
    expect(view.receipt({ worldId: WORLD, principalId: 'pA', key: 'k2' })).toMatchObject({
      receipt: { status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' },
    });
    expect(view.observe({ worldId: WORLD, principalId: 'pA' })).toMatchObject({ actors: [{ balances: [{ qty: '5' }] }] });

    const status = await statusViaPort(dir, WORLD);
    expect(status).toMatchObject({ code: 'OK', running: true, intervalMs: 40, accepts: 2, runner: { halted: false } });
    const tickSeen = status.code === 'OK' ? Number(status.head.tick) : -1;
    expect(tickSeen).toBeGreaterThanOrEqual(acceptedAtTick + 5);

    // kill the running world: no shutdown code runs
    await child.kill();
    // the lock died with the process, the pipe is gone, and everything acknowledged is on disk
    const step = await eventually(async () => {
      const r = await stepWorld(dir, 1, { fault: null });
      if (r.code !== 'TICKED') throw new Error(`still ${r.code}`);
      return r;
    });
    expect(Number(step.head.tick)).toBeGreaterThan(tickSeen);
    expect(await statusViaPort(dir, WORLD, { timeoutMs: 2000 })).toEqual(UNAVAILABLE);
    expect(await submitToWorld(dir, req('pA', utf8(K1_LONG)), { fault: null })).toMatchObject({
      code: 'DUPLICATE',
      receipt: { principalSeq: '1', status: 'completed', deltaCount: '2' },
    });
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    const state = reader.loadState();
    expect(state.head()).toMatchObject({ lastAccept: '2', lastDelta: '2' });
    expect(reader.integrity()).toMatchObject({ sqlite: 'ok', orphanDeltas: 0n, deltaCount: 2n });
    // ops metrics of the real-time ticks were recorded with their lag
    const ops = reader.readOpsTicks();
    expect(ops.length).toBeGreaterThan(5);
    expect(ops.slice(0, 5).every((o) => o.lagMs !== null && o.lagMs >= 0n && o.durationUs > 0n)).toBe(true);
  });

  it('a clean stop releases the lock and the port', async () => {
    const dir = initG1();
    const child = spawnTs(WORLD_CHILD, ['run', dir, '40']);
    await child.waitForLine((l) => l === 'ready');
    expect(await submitViaPort(dir, req('pA', utf8(K1_LONG)))).toMatchObject({ code: 'ACCEPTED' });
    child.send('stop');
    expect((await child.exited()).code).toBe(0);
    expect(child.lines.at(-1)).toMatch(/^closed \{"ticks":/);
    expect(await submitViaPort(dir, req('pA', utf8(K1_LONG)), { timeoutMs: 2000 })).toEqual(UNAVAILABLE);
    expect(await stepWorld(dir, 1, { fault: null })).toMatchObject({ code: 'TICKED' });
  });
});

describe('AC-04: readers beside a writing process see only whole commits', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('5 reader connections, each read = head + all rows + recomputed roots, while another process accepts and ticks', async () => {
    const dir = initG1();
    const rounds = 120;
    const child = spawnTs(WORLD_CHILD, ['churn', dir, String(rounds)]);
    await child.waitForLine((l) => l === 'ready');
    const readers = Array.from({ length: 5 }, () => {
      const r = openReader(dir);
      onCleanup(() => r.close());
      return r;
    });
    const seen = new Set<string>();
    let reads = 0;
    const writer = { finished: false };
    const finish = (): void => {
      writer.finished = true;
    };
    void child.waitForLine((l) => l.startsWith('done')).then(finish, finish);
    child.send('go');
    while (!writer.finished) {
      for (const r of readers) {
        r.withReadSnapshot((view) => {
          const head = view.readHead();
          const state = view.loadState(); // throws CORRUPT_HISTORY unless rows, roots, log tail and head all agree
          expect(state.recomputeRoots()).toEqual({ stateRoot: head.stateRoot, controlRoot: head.controlRoot });
          expect(view.readHead()).toEqual(head);
          // conservation at every boundary: 10 grain, nobody negative, never a one-sided transfer
          const qty = ['A', 'B', 'G'].map((a) => BigInt(state.get('balance', [a, 'grain'])?.qty ?? '-1'));
          expect(qty.every((q) => q >= 0n)).toBe(true);
          expect(qty.reduce((x, y) => x + y, 0n)).toBe(10n);
          seen.add(head.commitNo);
          reads += 1;
        });
      }
      await new Promise((r) => setImmediate(r)); // let the child's output arrive
    }
    expect((await child.exited()).code, child.stderr()).toBe(0);
    const last = child.lines.at(-1)!.split(' ');
    expect(last[1]).toBe(String(rounds * 2));
    for (const r of readers) expect(r.readHead()).toMatchObject({ commitNo: String(rounds * 2), logHead: last[2] });
    // the readers really ran beside the writer: they caught many different boundaries, not just the two ends
    expect(reads).toBeGreaterThan(20);
    expect(seen.size).toBeGreaterThan(10);
  });
});
