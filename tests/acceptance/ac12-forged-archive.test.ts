// AC-12 "an invalid generation cannot be published": the auditor's E5 reproduction
// (docs/phase0-acceptance-record.md §4.2, §7) through the real `mw` executable.
//
// A published archive is rewritten CONSISTENTLY so that its last tick mints
// 1,000,000 grain for A out of nothing: the delta and its digest, the control
// diff, both roots, the commit chain, the tail snapshot, every file length and
// digest in manifest.json, and manifest.sha256 are recomputed. Every check that
// does not evaluate a rule passes. `restore` must still refuse it, because it
// runs a full Verify from Genesis before anything is published (spec §10
// recovery step 3; architecture §11).
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mintOnLastCommit } from '../../packages/store-sqlite/test/forge-archive.ts';
import { commandFiles, k1, k2, mw, ok, tempDir } from './helpers.ts';

const shared = mkdtempSync(join(tmpdir(), 'mw-ac12f-'));
const W = join(shared, 'world');
const ARCHIVE = join(shared, 'archive');

beforeAll(async () => {
  const file = commandFiles();
  await ok('init', '--fixture', 'G1', '--dir', W);
  await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k1', k1()));
  await ok('submit', '--dir', W, '--as', 'pA', '--file', file('k2', k2()));
  await ok('step', '--dir', W, '--count', '4');
  await ok('archive', '--dir', W, '--out', ARCHIVE);
}, 120_000);

afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

function forgedCopy(): { dir: string; logHead: string } {
  const dir = join(tempDir(), 'forged');
  cpSync(ARCHIVE, dir, { recursive: true });
  const forged = mintOnLastCommit(dir);
  expect(forged).toMatchObject({ before: '7', after: '1000007', commitNo: '6' });
  return { dir, logHead: forged.logHead };
}

describe('AC-12: a consistently re-sealed generation that breaks the rules is never published', () => {
  it('every check short of re-evaluating the rules passes: replay over the forged archive succeeds', async () => {
    const forged = forgedCopy();
    const replayed = await ok('replay', '--archive', forged.dir);
    expect(replayed).toMatchObject({ code: 'OK', basis: 'genesis', commitNo: '6', head: { logHead: forged.logHead } });
  });

  it('restore refuses it with CORRUPT_HISTORY (exit 4), naming the commit, and leaves no world and no staging directory', async () => {
    const forged = forgedCopy();
    const parent = tempDir();
    const into = join(parent, 'restored');
    const r = await mw('restore', '--archive', forged.dir, '--into', into);
    expect(r.exit, r.stdout).toBe(4);
    expect(r.out).toMatchObject({ code: 'CORRUPT_HISTORY', retryable: false, commitNo: '6' });
    expect(readdirSync(parent)).toEqual([]);
    // nothing to open, nothing to step
    const observed = await mw('observe', '--dir', into, '--as', 'pB');
    expect(observed.exit).toBe(2);
    expect(observed.out).toMatchObject({ code: 'NOT_AVAILABLE' });
    expect((await mw('step', '--dir', into, '--count', '1')).exit).not.toBe(0);
    // verify over the archive says the same, at the same commit
    const verified = await mw('verify', '--archive', forged.dir);
    expect(verified.exit).toBe(4);
    expect(verified.out).toMatchObject({ code: 'CORRUPT_HISTORY', mismatch: { commitNo: '6' } });
  });

  it('the generation it was forged from restores and verifies (the refusal above is the forgery)', async () => {
    const into = join(tempDir(), 'restored');
    expect(await ok('restore', '--archive', ARCHIVE, '--into', into)).toMatchObject({ commits: '7', head: { commitNo: '6', tick: '4' } });
    expect(await ok('verify', '--dir', into)).toMatchObject({ code: 'VERIFIED', basis: 'genesis', verifiedCommits: '7' });
  });
});
