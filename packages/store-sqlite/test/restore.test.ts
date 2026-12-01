// Restore: Verify before publication (architecture §11, spec §10 recovery step 3),
// staging that can never be opened as a world, and the target checks.
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CorruptHistoryError, defaultRegistry } from '@mw/core';
import { replay, verify } from '@mw/verify';
import { DB_FILE, StoreError, createWorld, openArchive, openReader, openWriter, restoreArchive, writeArchive } from '../src/index.ts';
import { mintOnLastCommit } from './forge-archive.ts';
import { BASELINE_STEPS, controlRun, manifestFor, onCleanup, spawnTs, tempDir } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const RESTORE_CHILD = new URL('./children/restore-child.ts', import.meta.url);

function worldAt(to: number): string {
  const dir = tempDir();
  createWorld(dir, manifestFor(control.commits[0]!, control.env), control.commits[0]!, control.states[0]!, { fault: null });
  const w = openWriter(dir, { fault: null });
  for (let n = 1; n <= to; n++) w.commit(control.commits[n]!);
  w.close();
  return dir;
}

function archiveOf(to: number): string {
  const out = join(tempDir(), 'gen');
  writeArchive(worldAt(to), out);
  return out;
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a failure');
}

/** Every directory under `root` (itself included). */
function directories(root: string): string[] {
  const out = [root];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...directories(join(root, entry.name)));
  }
  return out;
}

describe('restore runs a full Verify from Genesis before it publishes anything', () => {
  it('a consistently re-sealed archive whose last tick mints 1,000,000 grain is CORRUPT_HISTORY, and leaves nothing', () => {
    const archiveDir = archiveOf(6);
    const forged = mintOnLastCommit(archiveDir);
    expect(forged).toMatchObject({ before: '7', after: '1000007', commitNo: '6' });
    // every check that does not evaluate a rule passes: files, chain, genesis, tail snapshot, replay
    const opened = openArchive(archiveDir);
    expect(opened.manifest.logHead).toBe(forged.logHead);
    expect(replay(opened.history, { resume: true }).head.logHead).toBe(forged.logHead);
    // only re-evaluation can tell
    expect(verify(opened.history, defaultRegistry())).toMatchObject({ ok: false, code: 'CORRUPT_HISTORY', mismatch: { commitNo: '6' } });

    const parent = tempDir();
    const into = join(parent, 'restored');
    const e = thrown(() => restoreArchive(archiveDir, into));
    expect(e).toBeInstanceOf(CorruptHistoryError);
    expect(e).toMatchObject({ code: 'CORRUPT_HISTORY', commitNo: '6' });
    expect(readdirSync(parent)).toEqual([]); // no world, no staging directory
    expect(() => openReader(into)).toThrow(expect.objectContaining({ code: 'NO_WORLD' }));
  });

  it('the sound archive the forgery was made from restores (the failure above is the forgery)', () => {
    const archiveDir = archiveOf(6);
    expect(restoreArchive(archiveDir, join(tempDir(), 'restored')).head).toEqual(control.heads[6]);
  });
});

describe('an interrupted restore leaves nothing that opens as a world', () => {
  it('killed while building: no openable world anywhere next to the target; the next restore succeeds and sweeps the staging', async () => {
    const archiveDir = archiveOf(8);
    const parent = tempDir();
    const into = join(parent, 'restored');
    // write commits of a restore: genesis creation, then one per archived commit; die after the 4th
    const child = spawnTs(RESTORE_CHILD, [archiveDir, into, '4']);
    const exit = await child.exited();
    expect(exit.code === 0 && exit.signal === null, child.stderr()).toBe(false);
    expect(child.stderr()).toMatch(/killed after write commit 4/);
    expect(existsSync(into)).toBe(false);
    const leftovers = readdirSync(parent);
    expect(leftovers.length).toBe(1);
    expect(leftovers[0]).toMatch(/^restored\.restoring-[0-9]+-[0-9a-f]{8}$/);
    for (const dir of directories(parent)) {
      expect(() => openReader(dir), dir).toThrow(expect.objectContaining({ code: 'NO_WORLD' }));
      expect(() => openWriter(dir, { fault: null }), dir).toThrow(expect.objectContaining({ code: 'NO_WORLD' }));
      expect(existsSync(join(dir, DB_FILE)), dir).toBe(false);
    }

    const result = restoreArchive(archiveDir, into);
    expect(result.head).toEqual(control.heads[8]);
    expect(readdirSync(parent)).toEqual(['restored']); // the stale staging directory was swept
    const r = openReader(into);
    onCleanup(() => r.close());
    expect(r.loadState().head()).toEqual(control.heads[8]);
  });

  it('concurrent restores into one target: one wins, the others are TARGET_NOT_EMPTY, nobody sweeps a live staging directory', async () => {
    // every restore sweeps stale staging siblings of its target first; the live ones of the others must survive that
    const archiveDir = archiveOf(8);
    const parent = tempDir();
    const into = join(parent, 'restored');
    const children = [0, 1, 2, 3].map(() => spawnTs(RESTORE_CHILD, [archiveDir, into]));
    const outcomes = await Promise.all(
      children.map(async (c) => {
        await c.exited();
        return JSON.parse(c.lines.at(-1) ?? '{}') as { ok: boolean; name?: string; code?: string; message?: string };
      }),
    );
    // exactly one restore wins; every loser says why (TARGET_NOT_EMPTY), none fails with a raw file-system error
    expect(outcomes.filter((o) => o.ok).length, JSON.stringify(outcomes)).toBe(1);
    for (const o of outcomes.filter((x) => !x.ok)) expect(o, JSON.stringify(o)).toMatchObject({ name: 'StoreError', code: 'TARGET_NOT_EMPTY' });
    expect(readdirSync(parent)).toEqual(['restored']);
    const r = openReader(into);
    onCleanup(() => r.close());
    expect(r.loadState().head()).toEqual(control.heads[8]);
  });
});

describe('restore and archive targets', () => {
  it('a restore target that is a file is TARGET_NOT_DIRECTORY; one that is not empty is TARGET_NOT_EMPTY', () => {
    const archiveDir = archiveOf(6);
    const parent = tempDir();
    const file = join(parent, 'a-file');
    writeFileSync(file, 'x');
    expect(thrown(() => restoreArchive(archiveDir, file))).toMatchObject({ name: 'StoreError', code: 'TARGET_NOT_DIRECTORY' });
    expect(thrown(() => restoreArchive(archiveDir, join(file, 'below')))).toMatchObject({ name: 'StoreError', code: 'TARGET_NOT_DIRECTORY' });
    const busy = join(parent, 'busy');
    mkdirSync(busy);
    writeFileSync(join(busy, 'keep.txt'), 'mine');
    const e = thrown(() => restoreArchive(archiveDir, busy));
    expect(e).toBeInstanceOf(StoreError);
    expect(e).toMatchObject({ code: 'TARGET_NOT_EMPTY' });
    expect(readdirSync(busy)).toEqual(['keep.txt']);
    expect(statSync(file).isFile()).toBe(true);
    expect(readdirSync(parent).sort()).toEqual(['a-file', 'busy']);
  });

  it('losing the race for the target (it filled up while the restore was building) is TARGET_NOT_EMPTY, and the winner is left alone', () => {
    const archiveDir = archiveOf(8);
    const parent = tempDir();
    const into = join(parent, 'restored');
    let planted = false;
    const e = thrown(() =>
      restoreArchive(archiveDir, into, {
        fault: (point, commitNo) => {
          if (!planted && point === 'after-commit' && commitNo === 5n) {
            planted = true;
            worldInto(into); // another process published a world there meanwhile
          }
        },
      }),
    );
    expect(planted).toBe(true);
    expect(e).toBeInstanceOf(StoreError);
    expect(e).toMatchObject({ code: 'TARGET_NOT_EMPTY' });
    expect(readdirSync(parent)).toEqual(['restored']); // the staging directory is gone
    const r = openReader(into);
    onCleanup(() => r.close());
    expect(r.readHead()).toEqual(control.heads[0]); // the other world is untouched
  });

  it('an archive target that is a file is TARGET_NOT_DIRECTORY; one that is not empty is TARGET_NOT_EMPTY', () => {
    const dir = worldAt(6);
    const parent = tempDir();
    const file = join(parent, 'a-file');
    writeFileSync(file, 'x');
    expect(thrown(() => writeArchive(dir, file))).toMatchObject({ name: 'StoreError', code: 'TARGET_NOT_DIRECTORY' });
    const busy = join(parent, 'busy');
    mkdirSync(busy);
    writeFileSync(join(busy, 'keep.txt'), 'mine');
    expect(thrown(() => writeArchive(dir, busy))).toMatchObject({ name: 'StoreError', code: 'TARGET_NOT_EMPTY' });
    expect(readdirSync(busy)).toEqual(['keep.txt']);
  });
});

describe('a failed archive run leaves nothing behind', () => {
  it('a directory it created is removed; one that existed (empty) is emptied again', () => {
    const dir = worldAt(6);
    const parent = tempDir();
    const fresh = join(parent, 'fresh');
    // the history and the snapshot are written before the lockfile copy fails (a directory is not a file)
    expect(() => writeArchive(dir, fresh, { lockfilePath: parent })).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(existsSync(fresh)).toBe(false);
    const existing = join(parent, 'existing');
    mkdirSync(existing);
    expect(() => writeArchive(dir, existing, { lockfilePath: parent })).toThrow(expect.objectContaining({ code: 'EISDIR' }));
    expect(readdirSync(existing)).toEqual([]);
    expect(readdirSync(parent).sort()).toEqual(['existing']);
  });
});

function worldInto(dir: string): void {
  createWorld(dir, manifestFor(control.commits[0]!, control.env, { worldId: 'w-winner' }), control.commits[0]!, control.states[0]!, { fault: null });
}
