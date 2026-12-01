// AC-21 (partial, by decision): archive generations of one world.
//
// There is no legacy `arch-v1` reader: v0.1.0 was never implemented, so no
// arch-v1 archive exists to read. What is exercised is the part that applies to
// arch-v1.2 (and arch-v1.1, which is still read): several generations of the same world, a swapped world manifest,
// and that archiving leaves the source world untouched.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMITS, commandFiles, k1, mw, ok, readArchiveFile, readManifestJson, tempDir, writeManifestJson } from './helpers.ts';

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

/** A G1 world with k1 accepted and four ticks done. */
async function worldAtTick4(dir: string, worldId: string, lineageId: string, kFile: string): Promise<void> {
  await ok('init', '--fixture', 'G1', '--dir', dir, '--world-id', worldId, '--lineage-id', lineageId);
  await ok('submit', '--dir', dir, '--as', 'pA', '--file', kFile);
  await ok('step', '--dir', dir, '--count', '4');
}

describe('AC-21 (partial): archive generations of one world', () => {
  it('two generations taken at different commits restore to the same world and verify; archiving does not touch the source', async () => {
    const base = tempDir();
    const W = join(base, 'world');
    const file = commandFiles();
    await worldAtTick4(W, 'w-gen', 'l-gen', file('k1', k1()));
    const dbBefore = sha256(join(W, 'world.db'));
    const headBefore = (await ok('inspect', '--dir', W))['head'];
    const gen1 = join(base, 'gen-1');
    const a1 = await ok('archive', '--dir', W, '--out', gen1);
    // archiving only reads: the database file is byte-identical and the head is where it was
    expect(sha256(join(W, 'world.db'))).toBe(dbBefore);
    expect((await ok('inspect', '--dir', W))['head']).toEqual(headBefore);

    await ok('step', '--dir', W, '--count', '2');
    const gen2 = join(base, 'gen-2');
    const a2 = await ok('archive', '--dir', W, '--out', gen2);
    expect([a1['lastCommitNo'], a2['lastCommitNo']]).toEqual(['5', '7']);
    expect(a1['manifestDigest']).not.toBe(a2['manifestDigest']);
    expect([a1['worldId'], a2['worldId'], a1['genesisHash']]).toEqual(['w-gen', 'w-gen', a2['genesisHash']]);

    const R1 = join(base, 'r1');
    const R2 = join(base, 'r2');
    const [r1, r2] = await Promise.all([ok('restore', '--archive', gen1, '--into', R1), ok('restore', '--archive', gen2, '--into', R2)]);
    expect([r1['worldId'], r1['lineageId'], r2['worldId'], r2['lineageId']]).toEqual(['w-gen', 'l-gen', 'w-gen', 'l-gen']);
    expect([r1['manifestDigest'], r2['manifestDigest']]).toEqual([a1['manifestDigest'], a2['manifestDigest']]);
    const [v1, v2] = await Promise.all([ok('verify', '--dir', R1), ok('verify', '--dir', R2)]);
    expect(v1).toMatchObject({ code: 'VERIFIED', basis: 'genesis', throughCommit: '5' });
    expect(v2).toMatchObject({ code: 'VERIFIED', basis: 'genesis', throughCommit: '7' });
    // the older generation, moved forward with the same inputs, arrives where the newer one is: one history, two generations
    await ok('step', '--dir', R1, '--count', '2');
    expect((await ok('inspect', '--dir', R1))['head']).toEqual((await ok('inspect', '--dir', R2))['head']);
    // the original records inside the archives are byte-identical where they overlap
    const lines1 = readArchiveFile(gen1, COMMITS).toString('utf8');
    const lines2 = readArchiveFile(gen2, COMMITS).toString('utf8');
    expect(lines2.startsWith(lines1)).toBe(true);
  });

  it('an archive whose world manifest alone was replaced is detected', async () => {
    const base = tempDir();
    const W = join(base, 'world');
    const file = commandFiles();
    await worldAtTick4(W, 'w-true', 'l-true', file('k1', k1()));
    const arch = join(base, 'arch');
    await ok('archive', '--dir', W, '--out', arch);

    // 1. edited in place: the manifest no longer matches its published check value
    const edited = join(base, 'edited');
    cpSync(arch, edited, { recursive: true });
    const m1 = readManifestJson(edited);
    m1['world'].worldId = 'w-fake';
    writeManifestJson(edited, m1, { sidecar: false });
    const e1 = await mw('restore', '--archive', edited, '--into', join(base, 'out1'));
    expect({ exit: e1.exit, check: e1.out['check'] }).toEqual({ exit: 4, check: 'manifest-digest' });

    // 2. edited and its check value recomputed: the snapshot still names the true world
    for (const [field, value] of [
      ['worldId', 'w-fake'],
      ['lineageId', 'l-fake'],
    ] as const) {
      const swapped = join(base, `swapped-${field}`);
      cpSync(arch, swapped, { recursive: true });
      const m2 = readManifestJson(swapped);
      m2['world'][field] = value;
      writeManifestJson(swapped, m2);
      const e2 = await mw('restore', '--archive', swapped, '--into', join(base, `out-${field}`));
      expect({ exit: e2.exit, code: e2.out['code'], check: e2.out['check'] }, field).toEqual({ exit: 4, code: 'CORRUPT_HISTORY', check: 'world' });
      expect((await mw('verify', '--archive', swapped)).exit).toBe(4);
      expect(existsSync(join(base, `out-${field}`))).toBe(false);
    }
    // the untouched archive is fine
    expect((await ok('restore', '--archive', arch, '--into', join(base, 'good')))['worldId']).toBe('w-true');
  });
});
