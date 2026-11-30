import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCK_FILE, WriterLock, betterSqlite3Driver, createWorld, openReader, openWriter } from '../src/index.ts';
import { BASELINE_STEPS, controlRun, createG1, eventually, manifestFor, onCleanup, spawnTs, tempDir } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const HOLD_WRITER = new URL('./children/hold-writer.ts', import.meta.url);
const LEAK_LOCK = new URL('./children/leak-lock.ts', import.meta.url);
const LOCKED = expect.objectContaining({ code: 'WRITER_LOCKED' });

describe('writer exclusivity (architecture §4.2)', () => {
  it('same process: a second writer is refused while the first lives, and admitted after it closed', () => {
    const dir = createG1(control);
    const first = openWriter(dir, { fault: null });
    onCleanup(() => first.close());
    expect(first.lockHeld).toBe(true);
    expect(() => openWriter(dir, { fault: null })).toThrow(LOCKED);
    expect(() => openWriter(dir, { fault: null })).toThrow(LOCKED); // the refused attempt changed nothing
    expect(existsSync(join(dir, LOCK_FILE))).toBe(true);
    first.commit(control.commits[1]!); // still the writer
    first.close();
    expect(first.lockHeld).toBe(false);
    const second = openWriter(dir, { fault: null });
    onCleanup(() => second.close());
    expect(second.readHead()).toEqual(control.heads[1]);
  });

  it('readers are never blocked by the writer lock', () => {
    const dir = createG1(control);
    const w = openWriter(dir, { fault: null });
    onCleanup(() => w.close());
    const r = openReader(dir);
    onCleanup(() => r.close());
    w.commit(control.commits[1]!);
    expect(r.readHead()).toEqual(control.heads[1]);
  });

  it('createWorld is refused while a writer lock is held on the directory', () => {
    const dir = tempDir();
    const lock = WriterLock.acquire(dir, betterSqlite3Driver);
    onCleanup(() => lock.release());
    const g = control.commits[0]!;
    expect(() => createWorld(dir, manifestFor(g, control.env), g, control.states[0]!, { fault: null })).toThrow(LOCKED);
    lock.release();
    lock.release(); // idempotent
    createWorld(dir, manifestFor(g, control.env), g, control.states[0]!, { fault: null });
  });

  it('the lock does not depend on anyone keeping a reference to it (garbage collection must not release it)', async () => {
    // In a fresh process an unreferenced SQLite handle is finalized within milliseconds, which would
    // silently drop the OS lock; held locks are therefore pinned by lock.ts until release().
    const dir = createG1(control);
    const child = spawnTs(LEAK_LOCK, [dir]);
    await child.waitForLine((l) => l === 'ready');
    for (let i = 0; i < 15; i++) {
      expect(() => openWriter(dir, { fault: null })).toThrow(LOCKED);
      await new Promise((r) => setTimeout(r, 40));
    }
    await child.kill();
    const w = await eventually(() => openWriter(dir, { fault: null }));
    w.close();
  });

  it('another process: refused while the holder lives; acquirable once the holder was killed (no stale lock)', async () => {
    const dir = createG1(control);
    const child = spawnTs(HOLD_WRITER, [dir]);
    await child.waitForLine((l) => l.startsWith('ready'));
    // hold for a while: the child must keep the lock across event-loop turns and GC, not just at the instant it reports
    for (let i = 0; i < 10; i++) {
      expect(() => openWriter(dir, { fault: null })).toThrow(LOCKED);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(child.lines).toEqual(['ready commitNo=0']); // no LOCK-LOST
    // a second process is refused as well
    const rival = spawnTs(HOLD_WRITER, [dir]);
    const rivalExit = await rival.exited();
    expect(rivalExit.code === 0).toBe(false);
    expect(rival.stderr()).toContain('WRITER_LOCKED');
    // readers still work
    const r = openReader(dir);
    expect(r.readHead()).toEqual(control.heads[0]);
    r.close();

    await child.kill(); // TerminateProcess on Windows, SIGKILL elsewhere: no cleanup code runs in the child
    const w = await eventually(() => openWriter(dir, { fault: null }));
    onCleanup(() => w.close());
    w.commit(control.commits[1]!);
    expect(w.loadState().head()).toEqual(control.heads[1]);
  });

  it('another process: a clean close releases the lock', async () => {
    const dir = createG1(control);
    const child = spawnTs(HOLD_WRITER, [dir]);
    await child.waitForLine((l) => l.startsWith('ready'));
    expect(() => openWriter(dir, { fault: null })).toThrow(LOCKED);
    child.send('stop');
    expect((await child.exited()).code).toBe(0);
    const w = openWriter(dir, { fault: null });
    w.close();
  });
});
