// The interpreter set of an archive (spec §3, §10; architecture §11): rules/
// holds the source files of @mw/canon, @mw/core and @mw/verify, so that an
// archive alone can rebuild the code that interprets its history.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compareUtf8 } from '@mw/canon';
import { ArchiveError, createWorld, openArchive, openWriter, restoreArchive, writeArchive } from '../src/index.ts';
import { gitHeadOf } from '../src/archive.ts';
import { archiveFiles, copyArchive, flipByte, readManifestJson, reseal } from './archive-tools.ts';
import { BASELINE_STEPS, controlRun, manifestFor, tempDir } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const PACKAGES = new URL('../../', import.meta.url);

function worldAt(to: number): string {
  const dir = tempDir();
  createWorld(dir, manifestFor(control.commits[0]!, control.env), control.commits[0]!, control.states[0]!, { fault: null });
  const w = openWriter(dir, { fault: null });
  for (let n = 1; n <= to; n++) w.commit(control.commits[n]!);
  w.close();
  return dir;
}

/** Relative paths of every file under packages/<pkg>/src. */
function sourceFiles(pkg: string): string[] {
  const root = fileURLToPath(new URL(`${pkg}/src/`, PACKAGES));
  const walk = (dir: string, prefix: string): string[] =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
    );
  return walk('', '').sort(compareUtf8);
}

function archiveError(fn: () => unknown): ArchiveError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ArchiveError) return e;
    throw e;
  }
  throw new Error('expected an ArchiveError');
}

describe('rules/interpreter', () => {
  it('holds every src file of @mw/canon, @mw/core and @mw/verify, listed with length and SHA-256 in bundle.json and in the manifest', () => {
    const out = join(tempDir(), 'gen');
    const result = writeArchive(worldAt(6), out);
    const expected = ['canon', 'core', 'verify'].flatMap((pkg) => sourceFiles(pkg).map((rel) => `rules/interpreter/${pkg}/src/${rel}`)).sort(compareUtf8);
    const present = archiveFiles(out).filter((p) => p.startsWith('rules/interpreter/'));
    expect(present).toEqual(expected);
    // the copies are the files (checked byte for byte for the package this agent owns; the others by listing)
    for (const rel of sourceFiles('verify')) {
      expect(readFileSync(join(out, `rules/interpreter/verify/src/${rel}`)).equals(readFileSync(new URL(`verify/src/${rel}`, PACKAGES)))).toBe(true);
    }
    const bundle = JSON.parse(readFileSync(join(out, 'rules/bundle.json'), 'utf8'));
    expect(bundle.interpreter.packages.map((p: { name: string }) => p.name)).toEqual(['@mw/canon', '@mw/core', '@mw/verify']);
    const listed = bundle.interpreter.packages.flatMap((p: { files: unknown[] }) => p.files);
    const manifestEntries = result.manifest.files.filter((f) => f.path.startsWith('rules/interpreter/'));
    expect(listed).toEqual(manifestEntries);
    for (const f of listed as { path: string; bytes: string; sha256: string }[]) {
      const bytes = readFileSync(join(out, f.path));
      expect([f.bytes, f.sha256]).toEqual([String(bytes.length), sha256(bytes)]);
    }
    // the commit id is there exactly when git can name one; never an empty or malformed value
    if ('gitCommit' in bundle.interpreter) expect(bundle.interpreter.gitCommit).toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
    const head = gitHeadOf(fileURLToPath(new URL('../', PACKAGES)));
    expect(Object.keys(bundle.interpreter).sort()).toEqual(head === null ? ['packages'] : ['gitCommit', 'packages']);
    if (head !== null) expect(bundle.interpreter.gitCommit).toBe(head);
    // and the archive is still a sound archive
    expect(restoreArchive(out, join(tempDir(), 'restored')).head).toEqual(control.heads[6]);
  });

  it('two archives of the same world at the same commit from the same checkout are byte-identical', () => {
    const dir = worldAt(6);
    const a = join(tempDir(), 'a');
    const b = join(tempDir(), 'b');
    writeArchive(dir, a);
    writeArchive(dir, b);
    expect(archiveFiles(b)).toEqual(archiveFiles(a));
    for (const f of archiveFiles(a)) expect(readFileSync(join(b, f)).equals(readFileSync(join(a, f))), f).toBe(true);
  });

  it('an interpreter file that was changed, removed or left out of bundle.json is refused', () => {
    const good = join(tempDir(), 'gen');
    writeArchive(worldAt(6), good);
    const target = 'rules/interpreter/verify/src/verify.ts';

    const changed = copyArchive(good, join(tempDir(), 'changed'));
    flipByte(join(changed, target), 10);
    expect(archiveError(() => openArchive(changed))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'digest' });

    const removed = copyArchive(good, join(tempDir(), 'removed'));
    rmSync(join(removed, target));
    expect(archiveError(() => openArchive(removed))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'files' });

    // changed AND re-sealed in the manifest: bundle.json still names the original digest
    const resealed = copyArchive(good, join(tempDir(), 'resealed'));
    flipByte(join(resealed, target), 10);
    reseal(resealed);
    expect(archiveError(() => openArchive(resealed))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'bundle' });

    // removed from the archive AND from the manifest: bundle.json still lists it
    const dropped = copyArchive(good, join(tempDir(), 'dropped'));
    rmSync(join(dropped, target));
    reseal(dropped);
    expect(archiveError(() => openArchive(dropped))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'bundle' });

    // an extra file under rules/interpreter that bundle.json does not list
    const extra = copyArchive(good, join(tempDir(), 'extra'));
    writeFileSync(join(extra, 'rules/interpreter/verify/src/extra.ts'), 'export {};\n');
    reseal(extra);
    expect(archiveError(() => openArchive(extra))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'bundle' });

    // the manifest lists exactly what is on disk, interpreter files included
    expect(readManifestJson(good)['files'].some((f: { path: string }) => f.path === target)).toBe(true);
  });
});

describe('the git commit id of the checkout', () => {
  it('is taken from `git rev-parse HEAD` when that answers a commit id, and is null otherwise', () => {
    const id = 'a'.repeat(40);
    expect(gitHeadOf('.', () => `${id}\n`)).toBe(id);
    expect(gitHeadOf('.', () => `${'b'.repeat(64)}\n`)).toBe('b'.repeat(64));
    expect(gitHeadOf('.', () => 'fatal: not a git repository\n')).toBeNull();
    expect(gitHeadOf('.', () => '')).toBeNull();
    expect(
      gitHeadOf('.', () => {
        throw new Error('spawn git ENOENT');
      }),
    ).toBeNull();
  });
});
