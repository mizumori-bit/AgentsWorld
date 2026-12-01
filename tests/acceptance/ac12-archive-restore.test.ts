// AC-12: restore from an archive, damaged archives, and the old writer.
//
// NOT exercised here: another medium and another host. The archive is copied to
// another DIRECTORY of the same disk and restored on the same machine; fencing
// an old writer on a different host is an operating procedure (spec §10) that
// Phase 0 code does not implement.
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMMITS,
  SNAPSHOT,
  abg,
  archiveFiles,
  commandFiles,
  flipByte,
  k1,
  k2,
  mw,
  mwSpawn,
  ok,
  readCommitLines,
  readManifestJson,
  reseal,
  tempDir,
  toArchiveV11,
  writeCommitLines,
} from './helpers.ts';

// one world at tick 4 and one sound archive of it, shared by all cases (each case works on its own copy)
const shared = mkdtempSync(join(tmpdir(), 'mw-ac12-'));
const W = join(shared, 'world');
const ARCHIVE = join(shared, 'archive');
let worldId = '';

beforeAll(async () => {
  const file = commandFiles();
  worldId = (await ok('init', '--fixture', 'G1', '--dir', W))['worldId'];
  await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k1', k1()));
  await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k2', k2()));
  await ok('step', '--dir', W, '--count', '4');
  await ok('archive', '--dir', W, '--out', ARCHIVE);
}, 120_000);

afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

function copyOfArchive(): string {
  const copy = join(tempDir(), 'archive-copy');
  cpSync(ARCHIVE, copy, { recursive: true });
  return copy;
}

describe('AC-12: restore from a copy of the archive (same machine, another directory)', () => {
  it('a complete generation restores into an empty directory, verifies, and the next stage succeeds exactly once', async () => {
    const copy = copyOfArchive();
    const R = join(tempDir(), 'restored');
    const restored = await ok('restore', '--archive', copy, '--into', R);
    expect(restored).toMatchObject({ worldId, commits: '7', head: { tick: '4', commitNo: '6', lastDelta: '1' } });
    expect(await ok('verify', '--dir', R)).toMatchObject({ code: 'VERIFIED', basis: 'genesis', verifiedCommits: '7', storedState: 'matches' });
    // the next stage of the baseline: tick 5 moves exactly 2 grain to G, once
    expect(await ok('step', '--dir', R, '--count', '1')).toMatchObject({ tickAfter: '5', head: { lastDelta: '2' } });
    expect(abg((await ok('inspect', '--dir', R)) as never)).toBe('5/3/2');
    expect(await ok('step', '--dir', R, '--count', '3')).toMatchObject({ tickAfter: '8', head: { lastDelta: '2' } });
    expect(abg((await ok('inspect', '--dir', R)) as never)).toBe('5/3/2');
    // re-sending the command that scheduled it does not run it again
    const file = commandFiles();
    expect(await ok('submit', '--dir', R, '--as', 'pA', '--file', file('k1', k1()))).toMatchObject({
      code: 'DUPLICATE',
      receipt: { status: 'completed', deltaCount: '2' },
    });
    // the restored world is the same world (a backup generation), and the source was not touched
    expect((await ok('inspect', '--dir', R))['manifest'].worldId).toBe(worldId);
    expect((await ok('inspect', '--dir', W))['head']).toMatchObject({ tick: '4', commitNo: '6' });
  });

  it('an uncompressed arch-v1.1 copy of the same generation still restores and verifies', async () => {
    const copy = copyOfArchive();
    toArchiveV11(copy);
    expect(archiveFiles(copy)).toContain('history/commits.jsonl');
    expect(await ok('verify', '--archive', copy)).toMatchObject({ code: 'VERIFIED', verifiedCommits: '7' });
    const R = join(tempDir(), 'restored');
    expect(await ok('restore', '--archive', copy, '--into', R)).toMatchObject({ worldId, commits: '7', head: { tick: '4', commitNo: '6' } });
    expect(await ok('verify', '--dir', R)).toMatchObject({ code: 'VERIFIED', storedState: 'matches' });
  });

  it('restore only writes into an empty directory (exit 2), and leaves what is there alone', async () => {
    const busy = tempDir();
    writeFileSync(join(busy, 'keep.txt'), 'mine');
    const r = await mw('restore', '--archive', ARCHIVE, '--into', busy);
    expect(r.exit).toBe(2);
    expect(r.out).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false, reason: 'TARGET_NOT_EMPTY' });
    expect(readdirSync(busy)).toEqual(['keep.txt']);
    const overExisting = await mw('restore', '--archive', ARCHIVE, '--into', W); // never over a live world
    expect(overExisting.exit).toBe(2);
    expect((await ok('inspect', '--dir', W))['head']).toMatchObject({ commitNo: '6' });
  });
});

describe('AC-12: a damaged generation is refused (exit 4) and leaves no world', () => {
  type Damage = { name: string; check: string; apply: (dir: string) => void };
  const modifiedByte: Damage[] = [
    [COMMITS, 'digest'],
    [SNAPSHOT(6), 'digest'],
    ['rules/bundle.json', 'digest'],
    ['rules/package-lock.json', 'digest'],
    ['manifest.json', 'manifest-digest'],
    ['manifest.sha256', 'manifest-digest'],
  ].map(([path, check]) => ({
    name: `one modified byte in ${path!}`,
    check: check!,
    apply: (dir) => flipByte(join(dir, path!), 17),
  }));
  const cases: Damage[] = [
    {
      name: 'commits.jsonl.gz truncated (the tail of the history is missing)',
      check: 'length',
      apply: (dir) => {
        const path = join(dir, COMMITS);
        const bytes = readFileSync(path);
        writeFileSync(path, bytes.subarray(0, bytes.length - 500));
      },
    },
    ...modifiedByte,
    { name: 'manifest.json missing (an unpublished, half-transferred archive)', check: 'published', apply: (dir) => rmSync(join(dir, 'manifest.json')) },
    {
      name: 'a wrong length in the manifest',
      check: 'length',
      apply: (dir) => reseal(dir, (m) => {
        const f = m['files'].find((x: { path: string }) => x.path === COMMITS);
        f.bytes = String(Number(f.bytes) - 1);
      }),
    },
    {
      name: 'a wrong digest in the manifest',
      check: 'digest',
      apply: (dir) => reseal(dir, (m) => {
        m['files'].find((x: { path: string }) => x.path === SNAPSHOT(6)).sha256 = '0'.repeat(64);
      }),
    },
    {
      name: 'a broken hash chain, with every file digest recomputed to match',
      check: 'chain',
      apply: (dir) => {
        const commits = readCommitLines(dir);
        commits[5]!['prevHash'] = commits[3]!['hash'];
        writeCommitLines(dir, commits);
        reseal(dir);
      },
    },
    {
      name: 'a wrong content digest of the compressed history in the manifest (the file digest right)',
      check: 'content-digest',
      apply: (dir) => reseal(dir, (m) => {
        m['files'].find((x: { path: string }) => x.path === COMMITS).content.sha256 = '0'.repeat(64);
      }),
    },
    {
      name: 'the last commit removed, with every file digest recomputed to match',
      check: 'continuity',
      apply: (dir) => {
        writeCommitLines(dir, readCommitLines(dir).slice(0, -1));
        reseal(dir);
      },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const copy = copyOfArchive();
      c.apply(copy);
      const parent = tempDir();
      const into = join(parent, 'restored');
      const r = await mw('restore', '--archive', copy, '--into', into);
      expect(r.exit, r.stdout).toBe(4);
      expect(r.out).toMatchObject({ code: 'CORRUPT_HISTORY', retryable: false, check: c.check });
      expect(readdirSync(parent)).toEqual([]); // no world, no staging directory
      const noWorld = await mw('observe', '--dir', into, '--as', 'pA');
      expect(noWorld.exit).toBe(2);
      expect(noWorld.out).toMatchObject({ code: 'NOT_AVAILABLE', reason: 'NO_WORLD' });
      // the damaged generation cannot be replayed or verified either: it is not selectable at all
      expect((await mw('verify', '--archive', copy)).exit).toBe(4);
    });
  }

  it('the files of a sound archive are exactly the documented ones', () => {
    const files = archiveFiles(ARCHIVE);
    expect(files.filter((f) => !f.startsWith('rules/interpreter/'))).toEqual([
      'history/commits.jsonl.gz',
      'manifest.json',
      'manifest.sha256',
      'rules/bundle.json',
      'rules/package-lock.json',
      'snapshots/6.json.gz',
    ]);
    expect(readManifestJson(ARCHIVE)).toMatchObject({ schema: 'arch-v1.2' });
    // the interpreter's sources (architecture §11): the packages that generate, run and verify the rules
    for (const pkg of ['canon', 'core', 'verify']) expect(files).toContain(`rules/interpreter/${pkg}/src/index.ts`);
    expect(files.filter((f) => f.startsWith('rules/interpreter/')).every((f) => /^rules\/interpreter\/(canon|core|verify)\/src\/[\w/.-]+\.ts$/.test(f))).toBe(true);
    expect(existsSync(join(ARCHIVE, 'manifest.json.tmp'))).toBe(false);
  });
});

describe('AC-12: the old writer (same host only)', () => {
  it('while the original writer runs, a second writer on the same directory cannot start, and a restored copy is a separate directory', async () => {
    const live = join(tempDir(), 'live');
    await ok('restore', '--archive', ARCHIVE, '--into', live);
    const running = mwSpawn('run', '--dir', live, '--interval-ms', '100');
    await running.waitForLine((l) => l.includes('"running":true'));
    const second = await mw('run', '--dir', live, '--interval-ms', '100');
    expect(second.exit).toBe(3);
    expect(second.out).toMatchObject({ code: 'BUSY', retryable: true, reason: 'WRITER_LOCKED' });
    const stepped = await mw('step', '--dir', live, '--count', '1');
    expect(stepped.exit).toBe(3);
    expect(stepped.out).toMatchObject({ code: 'BUSY', reason: 'WRITER_LOCKED', ticks: '0' });
    // restoring over the directory of the running world is refused as well
    expect((await mw('restore', '--archive', ARCHIVE, '--into', live)).exit).toBe(2);
    await running.kill();
  });
});
