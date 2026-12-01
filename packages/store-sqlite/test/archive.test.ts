import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { H, canonicalize } from '@mw/canon';
import { GEN_G1_DIGEST, RULES_R2V2_DIGEST, RULES_R2_DIGEST, accept, defaultRegistry, genesis, makeEnv, switchRules, testRegistry, tick } from '@mw/core';
import type { CommitBundle, WorldState } from '@mw/core';
import { replay, verify } from '@mw/verify';
import {
  ArchiveError,
  DB_FILE,
  SqliteHistory,
  bindSnapshot,
  createWorld,
  openArchive,
  openReader,
  openWriter,
  readSnapshotFile,
  restoreArchive,
  writeArchive,
  writeSnapshot,
} from '../src/index.ts';
import { rebuildStaging } from '../src/archive.ts';
import {
  COMMITS,
  SNAPSHOT,
  archiveFiles,
  copyArchive,
  fileEntry,
  flipByte,
  readArchiveFile,
  readCommitLines,
  readManifestJson,
  readSnapshotJson,
  reseal,
  toArchiveV11,
  writeArchiveFile,
  writeCommitLines,
  writeManifestJson,
  writeSnapshotJson,
} from './archive-tools.ts';
import { BASELINE_STEPS, G1_PARAMS, G1_SEED, K1_TEXT, V1_GEN_DIGEST, V1_RULES_DIGEST, controlRun, manifestFor, onCleanup, tempDir, v1ManifestOf } from './helpers.ts';
import type { Control } from './helpers.ts';

const control = controlRun(BASELINE_STEPS);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** A world directory holding the baseline history up to commit `to`. */
function worldAt(to: number, c: Control = control, patch: Parameters<typeof manifestFor>[2] = {}): string {
  const dir = tempDir();
  createWorld(dir, manifestFor(c.commits[0]!, c.env, patch), c.commits[0]!, c.states[0]!, { fault: null });
  const w = openWriter(dir, { fault: null });
  for (let n = 1; n <= to; n++) w.commit(c.commits[n]!);
  w.close();
  return dir;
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

describe('HistorySource over a world database', () => {
  it('replay and verify read the database through it', () => {
    const dir = worldAt(8);
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    reader.withReadSnapshot((view) => {
      const history = new SqliteHistory(view);
      expect(history.manifest()).toEqual({ worldId: 'w-test', seed: G1_SEED, params: G1_PARAMS });
      expect(history.lastCommitNo()).toBe(8n);
      expect(history.commit(9n)).toBeUndefined();
      expect(history.commit(3n)?.hash).toBe(control.commits[3]!.hash);
      expect(history.commit(0n)?.record.kind).toBe('genesis'); // going back after reading forward
      for (let n = 0; n <= 8; n++) expect(replay(history, { atCommit: BigInt(n) }).head).toEqual(control.heads[n]);
      // atTick(T): the end of the tick commit that established T; later accepts are not included
      expect(replay(history, { atTick: 0n }).commitNo).toBe('0');
      expect(replay(history, { atTick: 4n }).head).toEqual(control.heads[6]);
      expect(replay(history, { resume: true }).head).toEqual(control.heads[8]);
      const verified = verify(history, defaultRegistry());
      expect(verified).toMatchObject({ ok: true, code: 'VERIFIED', basis: 'genesis', throughCommit: '8', verifiedCommits: '9', head: control.heads[8] });
    });
  });
});

describe('snapshot file', () => {
  it('is a restore point at the current head, bound to its world, and never overwrites', () => {
    const dir = worldAt(6);
    const out = join(tempDir(), 'tick4.snapshot.json');
    const result = writeSnapshot(dir, out);
    const bytes = readFileSync(out);
    expect(result).toEqual({ path: out, worldId: 'w-test', commitNo: '6', head: control.heads[6], bytes: String(bytes.length), sha256: sha256(bytes) });
    const text = bytes.toString('utf8');
    expect(text.endsWith('\n')).toBe(true);
    const file = readSnapshotFile(out);
    expect(canonicalize(file)).toBe(text.slice(0, -1)); // canonical C1, no numbers
    expect(Object.keys(file).sort()).toEqual(['commitNo', 'control', 'genesisHash', 'head', 'lineageId', 'schema', 'state', 'worldId']);
    expect(file).toMatchObject({ schema: 'mw-snapshot-v1', worldId: 'w-test', lineageId: 'l-test', genesisHash: control.commits[0]!.hash, commitNo: '6' });
    expect(canonicalize({ state: file.state, control: file.control })).toBe(canonicalize(control.states[6]!.dump()));
    expect(readdirSync(dirname(out))).toEqual(['tick4.snapshot.json']); // no temporary file left

    expect(archiveError(() => writeSnapshot(dir, out))).toMatchObject({ code: 'INVALID_DECLARATION', check: 'target' });
    expect(readFileSync(out).equals(bytes)).toBe(true);

    // replay and verify can start from it
    const reader = openReader(worldAt(8));
    onCleanup(() => reader.close());
    reader.withReadSnapshot((view) => {
      const world = view.readManifest();
      const history = new SqliteHistory(view, [bindSnapshot(file, world)]);
      expect(replay(history, { fromSnapshot: 6n, atTick: 6n })).toMatchObject({ basis: 'snapshot', startCommitNo: '6', appliedCommits: '2', head: control.heads[8] });
      expect(verify(history, defaultRegistry(), { fromSnapshot: 6n })).toMatchObject({ ok: true, basis: 'trusted-boundary', trustedBoundary: '6' });
    });
  });

  it('a snapshot of another world is refused even when every row and hash is identical', () => {
    const mine = worldAt(6);
    const theirs = worldAt(6, control, { worldId: 'w-other' });
    const out = join(tempDir(), 's.json');
    writeSnapshot(theirs, out);
    const file = readSnapshotFile(out);
    expect(file.head).toEqual(control.heads[6]); // same roots, same log head: world identity is outside the hash domain
    const reader = openReader(mine);
    onCleanup(() => reader.close());
    const world = reader.readManifest();
    expect(archiveError(() => bindSnapshot(file, world))).toMatchObject({ code: 'NOT_AVAILABLE', check: 'world' });
    expect(archiveError(() => bindSnapshot({ ...file, worldId: 'w-test', lineageId: 'l-other' }, world))).toMatchObject({ code: 'NOT_AVAILABLE' });
    expect(archiveError(() => bindSnapshot({ ...file, worldId: 'w-test', genesisHash: '0'.repeat(64) }, world))).toMatchObject({ code: 'NOT_AVAILABLE' });
  });

  it('a damaged snapshot file is refused', () => {
    const out = join(tempDir(), 's.json');
    writeSnapshot(worldAt(6), out);
    const good = readFileSync(out, 'utf8');
    const cases: [string, string][] = [
      ['a changed balance', good.replace('"qty":"7"', '"qty":"8"')],
      ['a changed root', good.replace(control.heads[6]!.stateRoot, 'f'.repeat(64))],
      ['a JSON number', good.replace('"commitNo":"6"', '"commitNo":6')],
      ['a missing field', good.replace('"lineageId":"l-test",', '')],
      ['truncated', good.slice(0, good.length / 2)],
    ];
    for (const [name, text] of cases) {
      writeFileSync(out, text);
      expect(archiveError(() => readSnapshotFile(out)), name).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'snapshot' });
    }
    writeFileSync(out, good.replace('mw-snapshot-v1', 'mw-snapshot-v9'));
    expect(archiveError(() => readSnapshotFile(out))).toMatchObject({ code: 'UNSUPPORTED_VERSION' });
    // a restore point of a profile v1 world (its rules row names generator g1 v1): UNSUPPORTED_VERSION, not corruption
    writeFileSync(out, good.replace(`"gen":"${GEN_G1_DIGEST}"`, `"gen":"${V1_GEN_DIGEST}"`));
    expect(readFileSync(out, 'utf8')).toContain(V1_GEN_DIGEST);
    expect(archiveError(() => readSnapshotFile(out))).toMatchObject({ code: 'UNSUPPORTED_VERSION', check: 'snapshot' });
    expect(archiveError(() => readSnapshotFile(join(tempDir(), 'missing.json')))).toMatchObject({ code: 'INVALID_DECLARATION' });
  });
});

describe('archive (arch-v1.2: compressed history and snapshot)', () => {
  it('writes the documented layout, publishes the manifest last, and leaves the source untouched', () => {
    const dir = worldAt(6);
    const before = readFileSync(join(dir, DB_FILE));
    const out = join(tempDir(), 'gen-1');
    const result = writeArchive(dir, out);

    const interpreter = (paths: string[]): string[] => paths.filter((p) => p.startsWith('rules/interpreter/'));
    expect(interpreter(archiveFiles(out)).length).toBeGreaterThan(20); // the interpreter set (interpreter.test.ts)
    expect(archiveFiles(out).filter((p) => !p.startsWith('rules/interpreter/'))).toEqual([
      'history/commits.jsonl.gz',
      'manifest.json',
      'manifest.sha256',
      'rules/bundle.json',
      'rules/package-lock.json',
      'snapshots/6.json.gz',
    ]);
    const manifestBytes = readFileSync(join(out, 'manifest.json'));
    expect(result.manifestDigest).toBe(sha256(manifestBytes));
    expect(readFileSync(join(out, 'manifest.sha256'), 'utf8')).toBe(`${result.manifestDigest}  manifest.json\n`);
    const manifest = readManifestJson(out);
    expect(canonicalize(manifest)).toBe(manifestBytes.toString('utf8').trimEnd());
    expect(manifest).toEqual(result.manifest);
    const h = control.heads[6]!;
    expect(manifest).toMatchObject({
      schema: 'arch-v1.2',
      world: manifestFor(control.commits[0]!, control.env),
      genesisHash: control.commits[0]!.hash,
      firstCommitNo: '0',
      lastCommitNo: '6',
      tick: '4',
      lastDelta: '1',
      stateRoot: h.stateRoot,
      controlRoot: h.controlRoot,
      logHead: h.logHead,
      rulesDependencies: [RULES_R2_DIGEST],
    });
    // every entry: length and SHA-256 of the file on disk; a compressed file also the length and SHA-256 of its content
    for (const f of manifest['files'] as { path: string }[]) expect(f).toEqual(fileEntry(out, f.path));
    expect(manifest['files'].filter((f: { content?: unknown }) => f.content !== undefined).map((f: { path: string }) => f.path)).toEqual([COMMITS, SNAPSHOT(6)]);
    expect((manifest['files'] as { path: string }[]).map((f) => f.path)).toEqual([
      'history/commits.jsonl.gz',
      'rules/bundle.json',
      ...interpreter(archiveFiles(out)),
      'rules/package-lock.json',
      'snapshots/6.json.gz',
    ]);

    // one C1 line per commit, LF-terminated, no gaps, exactly the hashed material — read back with the standard gunzip
    const text = gunzipSync(readFileSync(join(out, COMMITS))).toString('utf8');
    expect(readFileSync(join(out, COMMITS)).length).toBeLessThan(Buffer.byteLength(text) / 3);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.includes('\r')).toBe(false);
    const lines = text.slice(0, -1).split('\n');
    expect(lines).toEqual(
      control.commits.slice(0, 7).map((c) => canonicalize({ hash: c.hash, prevHash: c.prevHash, record: c.record, deltas: c.deltas })),
    );

    const bundle = JSON.parse(readFileSync(join(out, 'rules/bundle.json'), 'utf8'));
    expect(bundle).toMatchObject({
      schema: 'rules-bundle-v1',
      gen: { id: 'g1', version: '2', digest: manifest['world'].gen },
      rules: [{ id: 'r2', version: '1', digest: RULES_R2_DIGEST }],
      canon: 'c1',
      rng: 'r1',
      engine: { abi: '1', storeSchema: 'mw-store-v1', archiveFormat: 'arch-v1.2', node: process.version, driver: 'better-sqlite3' },
      packageLock: { path: 'rules/package-lock.json' },
    });
    expect(readFileSync(join(out, 'rules/package-lock.json')).equals(readFileSync(new URL('../../../package-lock.json', import.meta.url)))).toBe(true);
    const snapshotText = gunzipSync(readFileSync(join(out, SNAPSHOT(6))));
    const snapshotCopy = join(tempDir(), 's6.json');
    writeFileSync(snapshotCopy, snapshotText);
    expect(readSnapshotFile(snapshotCopy)).toMatchObject({ worldId: 'w-test', commitNo: '6', head: h });

    // the source world was only read
    expect(readFileSync(join(dir, DB_FILE)).equals(before)).toBe(true);
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    expect(reader.loadState().head()).toEqual(h);
  });

  it('never overwrites: a completed archive, or any non-empty directory, is refused as a target', () => {
    const dir = worldAt(6);
    const out = join(tempDir(), 'gen');
    const first = writeArchive(dir, out);
    expect(() => writeArchive(dir, out)).toThrow(expect.objectContaining({ name: 'StoreError', code: 'TARGET_NOT_EMPTY' }));
    expect(sha256(readFileSync(join(out, 'manifest.json')))).toBe(first.manifestDigest);
    const busy = tempDir();
    writeFileSync(join(busy, 'note.txt'), 'x');
    expect(() => writeArchive(dir, busy)).toThrow(expect.objectContaining({ name: 'StoreError', code: 'TARGET_NOT_EMPTY' }));
    expect(readdirSync(busy)).toEqual(['note.txt']);
    // a claim left by another archive run that is still writing: refused, and the other run's file is left alone
    const claimed = tempDir();
    writeFileSync(join(claimed, 'manifest.json.tmp'), '');
    expect(() => writeArchive(dir, claimed)).toThrow(expect.objectContaining({ code: 'TARGET_NOT_EMPTY' }));
    expect(readdirSync(claimed)).toEqual(['manifest.json.tmp']);
    // an existing empty directory is fine
    expect(writeArchive(dir, tempDir()).manifest.lastCommitNo).toBe('6');
  });

  it('an archive of a broken world is not published', () => {
    const dir = worldAt(6);
    const w = openWriter(dir, { fault: null });
    w.withReadSnapshot((v) => v.stmt('UPDATE "row" SET v = ? WHERE tbl = ? AND k = ?').run('{"actorId":"A","qty":"99","resource":"grain"}', 'balance', '["A","grain"]'));
    w.close();
    const out = join(tempDir(), 'gen');
    expect(archiveError(() => writeArchive(dir, out))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'source' });
    expect(existsSync(out)).toBe(false);
  });

  it('replay and verify read an archive through its HistorySource', () => {
    const out = join(tempDir(), 'gen');
    writeArchive(worldAt(8), out);
    const archive = openArchive(out);
    expect(archive.history.lastCommitNo()).toBe(8n);
    expect(archive.history.snapshotCommitNos()).toEqual([8n]);
    expect(replay(archive.history, { atTick: 4n }).head).toEqual(control.heads[6]);
    expect(replay(archive.history, { fromSnapshot: 8n, resume: true })).toMatchObject({ appliedCommits: '0', head: control.heads[8] });
    expect(verify(archive.history, defaultRegistry())).toMatchObject({ ok: true, verifiedCommits: '9', head: control.heads[8] });
  });
});

/** The file-level check that fails when a file is replaced: its length, or else its digest (compressed sizes may or may not differ). */
const FILE_CHECK = expect.stringMatching(/^(length|digest)$/) as unknown as string;

describe('restore', () => {
  it('rebuilds the same world (same ids, same head, same rows) and the history continues identically', () => {
    const source = worldAt(6);
    const archiveDir = join(tempDir(), 'gen');
    const archived = writeArchive(source, archiveDir);
    const into = join(tempDir(), 'restored');
    const result = restoreArchive(archiveDir, into);
    expect(result).toEqual({
      path: into,
      worldId: 'w-test',
      lineageId: 'l-test',
      manifestDigest: archived.manifestDigest,
      commits: '7',
      head: control.heads[6],
    });
    expect(readdirSync(dirname(into))).toEqual(['restored']); // no staging directory left
    const a = openReader(source);
    const b = openReader(into);
    onCleanup(() => a.close());
    onCleanup(() => b.close());
    expect(b.readManifest()).toEqual(a.readManifest());
    expect(canonicalize(b.dump())).toBe(canonicalize(a.dump()));
    expect(b.readCommits(0n, 99n).map((c) => canonicalize([c.hash, c.prevHash, c.record, c.deltas]))).toEqual(
      a.readCommits(0n, 99n).map((c) => canonicalize([c.hash, c.prevHash, c.record, c.deltas])),
    );
    expect(b.integrity()).toMatchObject({ sqlite: 'ok', commitCount: 7n, deltaCount: 1n, orphanDeltas: 0n, foreignKeyViolations: 0n });
    // the next stage (tick 5 moves 2 grain to G) succeeds exactly once on the restored world
    const w = openWriter(into, { fault: null });
    onCleanup(() => w.close());
    w.commit(control.commits[7]!);
    w.commit(control.commits[8]!);
    expect(w.loadState().head()).toEqual(control.heads[8]);
    expect(() => w.commit(control.commits[7]!)).toThrow(expect.objectContaining({ code: 'STALE_HEAD' }));
    // an existing empty directory is an acceptable target; a second generation restores to the same world
    const again = restoreArchive(archiveDir, tempDir());
    expect(again.worldId).toBe('w-test');
  });

  it('refuses a target that is not empty, and leaves it alone', () => {
    const archiveDir = join(tempDir(), 'gen');
    writeArchive(worldAt(6), archiveDir);
    const busy = tempDir();
    writeFileSync(join(busy, 'keep.txt'), 'mine');
    expect(() => restoreArchive(archiveDir, busy)).toThrow(expect.objectContaining({ name: 'StoreError', code: 'TARGET_NOT_EMPTY' }));
    expect(readdirSync(busy)).toEqual(['keep.txt']);
    const existing = worldAt(2);
    expect(() => restoreArchive(archiveDir, existing)).toThrow(expect.objectContaining({ name: 'StoreError', code: 'TARGET_NOT_EMPTY' }));
    const r = openReader(existing);
    onCleanup(() => r.close());
    expect(r.readHead()).toEqual(control.heads[2]);
  });

  describe('a damaged or foreign archive is refused, naming the check, and no world appears', () => {
    // two sound archives shared by the cases below (each case damages its own copy)
    const shared = mkdtempSync(join(tmpdir(), 'mw-archive-'));
    const good = join(shared, 'good');
    const otherWorld = join(shared, 'other');
    beforeAll(() => {
      writeArchive(worldAt(6), good);
      writeArchive(worldAt(6, control, { worldId: 'w-twin', lineageId: 'l-twin' }), otherWorld); // ids of the same length: only content differs
    });
    afterAll(() => {
      rmSync(shared, { recursive: true, force: true });
    });

    type Case = { name: string; check: string; code?: string; damage: (dir: string) => void };
    const cases: Case[] = [
      { name: 'manifest.json missing (unpublished archive)', check: 'published', damage: (d) => rmSync(join(d, 'manifest.json')) },
      { name: 'manifest.sha256 missing', check: 'manifest-digest', damage: (d) => rmSync(join(d, 'manifest.sha256')) },
      { name: 'one byte of manifest.json changed', check: 'manifest-digest', damage: (d) => flipByte(join(d, 'manifest.json'), 40) },
      { name: 'one byte of manifest.sha256 changed', check: 'manifest-digest', damage: (d) => flipByte(join(d, 'manifest.sha256'), 3) },
      {
        name: 'only the world manifest swapped (worldId), check value recomputed',
        check: 'world',
        damage: (d) => {
          const m = readManifestJson(d);
          m['world'].worldId = 'w-other';
          writeManifestJson(d, m);
        },
      },
      {
        name: 'the whole world manifest of another world, check value recomputed',
        check: 'world',
        damage: (d) => {
          const m = readManifestJson(d);
          m['world'] = readManifestJson(otherWorld)['world'];
          writeManifestJson(d, m);
        },
      },
      { name: 'the snapshot of another world put in place (same rows, same hashes)', check: FILE_CHECK, damage: (d) => writeFileSync(join(d, SNAPSHOT(6)), readFileSync(join(otherWorld, SNAPSHOT(6)))) },
      {
        name: 'the snapshot of another world, file digests recomputed',
        check: 'world',
        damage: (d) => {
          writeFileSync(join(d, SNAPSHOT(6)), readFileSync(join(otherWorld, SNAPSHOT(6))));
          reseal(d);
        },
      },
      { name: 'commits.jsonl truncated', check: 'length', damage: (d) => writeFileSync(join(d, COMMITS), readFileSync(join(d, COMMITS)).subarray(0, 900)) },
      { name: 'one byte of commits.jsonl.gz changed', check: 'digest', damage: (d) => flipByte(join(d, COMMITS), 700) },
      { name: 'one byte of the snapshot changed', check: 'digest', damage: (d) => flipByte(join(d, SNAPSHOT(6)), 300) },
      { name: 'one byte of rules/bundle.json changed', check: 'digest', damage: (d) => flipByte(join(d, 'rules/bundle.json'), 30) },
      { name: 'one byte of the lockfile copy changed', check: 'digest', damage: (d) => flipByte(join(d, 'rules/package-lock.json'), 100) },
      {
        name: 'a wrong length in the manifest',
        check: 'length',
        damage: (d) => reseal(d, (m) => {
          m['files'][0].bytes = String(Number(m['files'][0].bytes) + 1);
        }),
      },
      {
        name: 'a wrong digest in the manifest',
        check: 'digest',
        damage: (d) => reseal(d, (m) => {
          m['files'][0].sha256 = 'a'.repeat(64);
        }),
      },
      { name: 'an unlisted extra file', check: 'files', damage: (d) => writeFileSync(join(d, 'history/extra.jsonl'), '') },
      { name: 'a listed file missing', check: 'files', damage: (d) => rmSync(join(d, 'rules/package-lock.json')) },
      {
        name: 'a file listed under an unexpected name',
        check: 'manifest',
        damage: (d) => reseal(d, (m) => {
          m['files'][0].path = '../outside.jsonl';
        }),
      },
      {
        name: 'the last commit dropped (tail missing), digests recomputed',
        check: 'continuity',
        damage: (d) => {
          writeCommitLines(d, readCommitLines(d).slice(0, -1));
          reseal(d);
        },
      },
      {
        name: 'a commit missing in the middle, digests recomputed',
        check: 'continuity',
        damage: (d) => {
          const c = readCommitLines(d);
          writeCommitLines(d, [...c.slice(0, 3), ...c.slice(4)]);
          reseal(d);
        },
      },
      {
        name: 'a broken hash chain (prevHash), digests recomputed',
        check: 'chain',
        damage: (d) => {
          const c = readCommitLines(d);
          c[4]!['prevHash'] = 'b'.repeat(64);
          writeCommitLines(d, c);
          reseal(d);
        },
      },
      {
        // only the linkage is wrong: commit 4 is re-hashed over a prevHash that names commit 2, so its own hash
        // matches its record; no other check of the archive can see this
        name: 'a broken linkage only (each commit hash valid, prevHash pointing elsewhere), digests recomputed',
        check: 'linkage',
        damage: (d) => {
          const c = readCommitLines(d);
          c[4]!['prevHash'] = c[2]!['hash'];
          c[4]!['hash'] = H('commit-v2', c[4]!['prevHash'], c[4]!['record']);
          writeCommitLines(d, c);
          reseal(d);
        },
      },
      {
        name: 'a record changed without its hash, digests recomputed',
        check: 'chain',
        damage: (d) => {
          const c = readCommitLines(d);
          c[3]!['record'].deltas = [];
          writeCommitLines(d, c);
          reseal(d);
        },
      },
      {
        name: 'a delta changed without its digest, digests recomputed',
        check: 'chain',
        damage: (d) => {
          const c = readCommitLines(d);
          c[3]!['deltas'][0].changes[0].after.qty = '9';
          writeCommitLines(d, c);
          reseal(d);
        },
      },
      {
        name: 'commit lines not in canonical form, digests recomputed',
        check: 'commits',
        damage: (d) => {
          writeArchiveFile(d, COMMITS, readArchiveFile(d, COMMITS).toString('utf8').replace('{"deltas":', '{ "deltas":'));
          reseal(d);
        },
      },
      {
        name: 'a manifest head that is not the last commit',
        check: 'bounds',
        damage: (d) => reseal(d, (m) => {
          m['logHead'] = 'c'.repeat(64);
        }),
      },
      {
        name: 'a seed that does not regenerate the recorded genesis',
        check: 'genesis',
        damage: (d) => reseal(d, (m) => {
          m['world'].seed = '1'.repeat(64);
        }),
      },
      {
        name: 'a rule dependency list that hides a bundle',
        check: 'rules',
        damage: (d) => reseal(d, (m) => {
          m['rulesDependencies'] = [];
        }),
      },
      {
        name: 'an unknown archive format',
        check: 'manifest',
        code: 'UNSUPPORTED_VERSION',
        damage: (d) => reseal(d, (m) => {
          m['schema'] = 'arch-v9';
        }),
      },
      {
        // profile v2 §13.3: a v1 archive is not corrupt, it is a version this build does not implement
        name: 'an archive of a profile v1 world (generator g1 v1, g1-params-v1, rules r1)',
        check: 'manifest',
        code: 'UNSUPPORTED_VERSION',
        damage: (d) => reseal(d, (m) => {
          m['world'] = v1ManifestOf(m['world']);
          m['rulesDependencies'] = [V1_RULES_DIGEST];
        }),
      },
      {
        name: 'an archive whose world names only another generator',
        check: 'manifest',
        code: 'UNSUPPORTED_VERSION',
        damage: (d) => reseal(d, (m) => {
          m['world'].gen = V1_GEN_DIGEST;
        }),
      },
    ];
    for (const c of cases) {
      it(c.name, () => {
        const damaged = copyArchive(good, join(tempDir(), 'gen'));
        c.damage(damaged);
        const parent = tempDir();
        const into = join(parent, 'restored');
        const e = archiveError(() => restoreArchive(damaged, into));
        expect({ code: e.code, check: e.check }, e.message).toEqual({ code: c.code ?? 'CORRUPT_HISTORY', check: c.check });
        expect(readdirSync(parent)).toEqual([]); // neither a world nor a staging directory
        expect(archiveError(() => openArchive(damaged))).toMatchObject({ check: c.check });
      });
    }

    it('the undamaged copy restores (the cases above fail because of the damage, not the copying)', () => {
      const copy = copyArchive(good, join(tempDir(), 'gen'));
      expect(restoreArchive(copy, join(tempDir(), 'restored')).head).toEqual(control.heads[6]);
      reseal(copy); // the test tool itself keeps a sound archive sound
      expect(restoreArchive(copy, join(tempDir(), 'restored')).head).toEqual(control.heads[6]);
    });
  });

  /**
   * Tick 1 re-recorded so that A ends with 6 instead of 7: the delta digest, the commit hash and the whole
   * chain after it are recomputed, the snapshot and the manifest are pointed at the new log head, and every
   * file digest is recomputed. The roots in the records are NOT recomputed.
   */
  function forgedTick1(): string {
    const archiveDir = join(tempDir(), 'gen');
    writeArchive(worldAt(6), archiveDir);
    const commits = readCommitLines(archiveDir);
    const delta = commits[3]!['deltas'][0];
    const change = delta.changes.find((c: { key: string[] }) => c.key[0] === 'A');
    expect(change.after.qty).toBe('7');
    change.after.qty = '6';
    commits[3]!['record'].deltas = [H('delta-v2', delta)];
    for (let n = 3; n < commits.length; n++) {
      commits[n]!['prevHash'] = commits[n - 1]!['hash'];
      commits[n]!['hash'] = H('commit-v2', commits[n]!['prevHash'], commits[n]!['record']);
    }
    const logHead = commits.at(-1)!['hash'] as string;
    writeCommitLines(archiveDir, commits);
    const snapshot = readSnapshotJson(archiveDir, 6);
    snapshot['head'].logHead = logHead;
    writeSnapshotJson(archiveDir, 6, snapshot);
    reseal(archiveDir, (m) => {
      m['logHead'] = logHead;
    });
    expect(openArchive(archiveDir).manifest.logHead).toBe(logHead); // every check of the archive itself passes
    return archiveDir;
  }

  it('a forged history that is consistent file by file and hash by hash is refused by the Verify that precedes the rebuild', () => {
    const archiveDir = forgedTick1();
    const parent = tempDir();
    expect(() => restoreArchive(archiveDir, join(parent, 'restored'))).toThrow(
      expect.objectContaining({ name: 'CorruptHistoryError', code: 'CORRUPT_HISTORY', commitNo: '3', table: 'balance', key: ['A', 'grain'] }),
    );
    expect(readdirSync(parent)).toEqual([]);
    // replay over the same archive finds it too, at the forged commit
    expect(() => replay(openArchive(archiveDir).history, { resume: true })).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', commitNo: '3' }));
  });

  it('the rebuild itself checks every commit as replay does (both roots, table domains), not only before-images and the chain', () => {
    // the rebuild step on its own, without the Verify that precedes it in restoreArchive
    const rebuild = (archiveDir: string): unknown => {
      const opened = openArchive(archiveDir);
      try {
        rebuildStaging(opened.history, opened.manifest.world, join(tempDir(), 'db'), defaultRegistry(), { fault: null });
      } catch (e) {
        return e;
      }
      return null;
    };
    // the roots of commit 3 do not follow from its rows: caught at commit 3, not at the end
    expect(rebuild(forgedTick1())).toMatchObject({ name: 'CorruptHistoryError', commitNo: '3', message: expect.stringMatching(/stateRoot mismatch/) });

    // a state change recorded against a control table (roots recomputed, everything re-sealed)
    const archiveDir = join(tempDir(), 'gen');
    writeArchive(worldAt(6), archiveDir);
    const commits = readCommitLines(archiveDir);
    commits[3]!['deltas'][0].changes.push({ table: 'clock', key: 'clock', before: { id: 'clock', tick: '1' }, after: { id: 'clock', tick: '1', x: 'y' } });
    commits[3]!['record'].deltas = [H('delta-v2', commits[3]!['deltas'][0])];
    for (let n = 3; n < commits.length; n++) {
      commits[n]!['prevHash'] = commits[n - 1]!['hash'];
      commits[n]!['hash'] = H('commit-v2', commits[n]!['prevHash'], commits[n]!['record']);
    }
    writeCommitLines(archiveDir, commits);
    const snapshot = readSnapshotJson(archiveDir, 6);
    snapshot['head'].logHead = commits.at(-1)!['hash'];
    writeSnapshotJson(archiveDir, 6, snapshot);
    reseal(archiveDir, (m) => {
      m['logHead'] = commits.at(-1)!['hash'];
    });
    expect(rebuild(archiveDir)).toMatchObject({ name: 'CorruptHistoryError', commitNo: '3', message: expect.stringMatching(/not in the state domain/) });
    // the sound archive rebuilds
    const sound = join(tempDir(), 'gen');
    writeArchive(worldAt(6), sound);
    expect(rebuild(sound)).toBeNull();
  });

  it('needs every rule bundle the history used (UNSUPPORTED_VERSION names it)', () => {
    // history: tick, switch to r2 v2, accept, tick
    const env = makeEnv(G1_SEED, G1_PARAMS, testRegistry());
    const g = genesis(env);
    const commits: CommitBundle[] = [g.commit];
    let state: WorldState = g.state;
    const push = (r: { state: WorldState; commit: CommitBundle }): void => {
      state = r.state;
      commits.push(r.commit);
    };
    push(tick(state, env));
    const switched = switchRules(state, env, RULES_R2V2_DIGEST);
    if (switched.code !== 'RULES_SWITCHED') throw new Error(switched.code);
    push(switched);
    const accepted = accept(state, env, 'pA', K1_TEXT);
    if (accepted.code !== 'ACCEPTED') throw new Error(accepted.code);
    push(accepted);
    push(tick(state, env));
    const dir = tempDir();
    createWorld(dir, manifestFor(g.commit, env), g.commit, g.state, { fault: null });
    const w = openWriter(dir, { fault: null });
    for (const c of commits.slice(1)) w.commit(c);
    w.close();

    const archiveDir = join(tempDir(), 'gen');
    const archived = writeArchive(dir, archiveDir, { registry: testRegistry() });
    expect(archived.manifest.rulesDependencies).toEqual([RULES_R2_DIGEST, RULES_R2V2_DIGEST].sort());
    expect(JSON.parse(readFileSync(join(archiveDir, 'rules/bundle.json'), 'utf8')).rules).toEqual(
      [RULES_R2_DIGEST, RULES_R2V2_DIGEST].sort().map((digest) => ({ id: 'r2', version: digest === RULES_R2_DIGEST ? '1' : '2', digest })),
    );
    const parent = tempDir();
    const e = archiveError(() => restoreArchive(archiveDir, join(parent, 'restored'))); // default registry: r2 v1 only
    expect(e).toMatchObject({ code: 'UNSUPPORTED_VERSION', check: 'rules' });
    expect(e.message).toContain(RULES_R2V2_DIGEST);
    expect(readdirSync(parent)).toEqual([]);
    const restored = restoreArchive(archiveDir, join(parent, 'restored'), { registry: testRegistry() });
    expect(restored.head).toEqual(state.head());
    expect(verify(openArchive(archiveDir, { registry: testRegistry() }).history, testRegistry())).toMatchObject({ ok: true });
    expect(verify(openArchive(archiveDir, { registry: testRegistry() }).history, defaultRegistry())).toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      digest: RULES_R2V2_DIGEST,
    });
  });
});

describe('compressed files (arch-v1.2) and the uncompressed arch-v1.1', () => {
  const entryOf = (m: Record<string, any>, path: string): Record<string, any> => m['files'].find((f: { path: string }) => f.path === path);

  it('a compressed file is checked twice: its own bytes, then what it decompresses to', () => {
    const good = join(tempDir(), 'gen');
    writeArchive(worldAt(6), good);
    const cases: { name: string; check: string; damage: (d: string) => void }[] = [
      {
        name: 'the content digest of the history does not match (file digest right)',
        check: 'content-digest',
        damage: (d) => reseal(d, (m) => {
          entryOf(m, COMMITS)['content'].sha256 = '0'.repeat(64);
        }),
      },
      {
        name: 'the content length of the snapshot does not match',
        check: 'content-length',
        damage: (d) => reseal(d, (m) => {
          entryOf(m, SNAPSHOT(6))['content'].bytes = '1';
        }),
      },
      {
        // the same content compressed by an ordinary gzip (one member, no block lengths): not the blocked form
        name: 'the history recompressed as plain gzip, all digests recomputed',
        check: 'gzip',
        damage: (d) => {
          writeFileSync(join(d, COMMITS), gzipSync(readArchiveFile(d, COMMITS), { level: 9 }));
          reseal(d);
        },
      },
      {
        // a member whose CRC32 does not match its data; the file digest is recomputed, the content digest kept
        name: 'a damaged gzip member with a recomputed file digest',
        check: 'gzip',
        damage: (d) => {
          const content = entryOf(readManifestJson(d), COMMITS)['content'];
          const bytes = readFileSync(join(d, COMMITS));
          bytes[bytes.length - 6] = bytes[bytes.length - 6]! ^ 0x01;
          writeFileSync(join(d, COMMITS), bytes);
          const manifest = readManifestJson(d);
          manifest['files'] = manifest['files'].map((f: { path: string }) => (f.path === COMMITS ? { path: COMMITS, bytes: String(bytes.length), sha256: sha256(bytes), content } : f));
          writeManifestJson(d, manifest);
        },
      },
      {
        name: 'a compressed file listed without its content digest',
        check: 'manifest',
        damage: (d) => reseal(d, (m) => {
          delete entryOf(m, COMMITS)['content'];
        }),
      },
      {
        name: 'an uncompressed history in an arch-v1.2 archive',
        check: 'manifest',
        damage: (d) => {
          writeFileSync(join(d, 'history/commits.jsonl'), readArchiveFile(d, COMMITS));
          rmSync(join(d, COMMITS));
          reseal(d);
        },
      },
    ];
    for (const c of cases) {
      const damaged = copyArchive(good, join(tempDir(), 'gen'));
      c.damage(damaged);
      const parent = tempDir();
      expect(archiveError(() => openArchive(damaged)), c.name).toMatchObject({ code: 'CORRUPT_HISTORY', check: c.check });
      expect(archiveError(() => restoreArchive(damaged, join(parent, 'restored'))), c.name).toMatchObject({ code: 'CORRUPT_HISTORY', check: c.check });
      expect(readdirSync(parent), c.name).toEqual([]); // neither a world nor a staging directory
    }
  });

  it('arch-v1.1 archives are still read: open, verify, replay, restore; and damage is still found', () => {
    const v12 = join(tempDir(), 'gen');
    writeArchive(worldAt(8), v12);
    const v11 = copyArchive(v12, join(tempDir(), 'gen'));
    toArchiveV11(v11);
    expect(archiveFiles(v11).filter((p) => !p.startsWith('rules/interpreter/'))).toEqual([
      'history/commits.jsonl',
      'manifest.json',
      'manifest.sha256',
      'rules/bundle.json',
      'rules/package-lock.json',
      'snapshots/8.json',
    ]);
    expect(readManifestJson(v11)['files'].some((f: { content?: unknown }) => f.content !== undefined)).toBe(false);
    const opened = openArchive(v11);
    expect(opened.manifest.schema).toBe('arch-v1.1');
    expect(verify(opened.history, defaultRegistry())).toMatchObject({ ok: true, verifiedCommits: '9', head: control.heads[8] });
    expect(replay(opened.history, { atTick: 4n }).head).toEqual(control.heads[6]);
    expect(restoreArchive(v11, join(tempDir(), 'restored')).head).toEqual(control.heads[8]);
    // the same generation in either format: the same content
    expect(readFileSync(join(v11, 'history/commits.jsonl')).equals(gunzipSync(readFileSync(join(v12, COMMITS))))).toBe(true);
    // damage of an uncompressed archive is still found by the digests
    const flipped = copyArchive(v11, join(tempDir(), 'gen'));
    flipByte(join(flipped, 'history/commits.jsonl'), 700);
    expect(archiveError(() => openArchive(flipped))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'digest' });
    // a v1.1 archive with a compressed file in it is malformed
    const mixed = copyArchive(v11, join(tempDir(), 'gen'));
    writeArchiveFile(mixed, 'snapshots/8.json.gz', readFileSync(join(mixed, 'snapshots/8.json')));
    rmSync(join(mixed, 'snapshots/8.json'));
    reseal(mixed);
    expect(archiveError(() => openArchive(mixed))).toMatchObject({ code: 'CORRUPT_HISTORY', check: 'manifest' });
  });

  it('the identity of an archive is its content: the manifest names each content digest, and any gzip tool reads the files', () => {
    const out = join(tempDir(), 'gen');
    writeArchive(worldAt(6), out);
    const manifest = readManifestJson(out);
    for (const path of [COMMITS, SNAPSHOT(6)]) {
      const content = gunzipSync(readFileSync(join(out, path))); // the standard multi-member gunzip
      expect(entryOf(manifest, path)['content']).toEqual({ bytes: String(content.length), sha256: sha256(content) });
    }
    expect(readSnapshotJson(out, 6)).toMatchObject({ schema: 'mw-snapshot-v1', commitNo: '6', head: control.heads[6] });
  });
});
