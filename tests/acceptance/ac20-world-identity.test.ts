// AC-20: world-qualified references. Two worlds from the same fixture, the season boundary, the wall clock.
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GOLDEN, commandFiles, goldenHead, k1, k2, mw, ok, reseal, tempDir } from './helpers.ts';

const NOT_AVAILABLE = { code: 'NOT_AVAILABLE', retryable: false };

/** A G1 world with k1 accepted and four ticks done: A, k1, delta 1, tick 4. */
async function worldAtTick4(dir: string, worldId: string, lineageId: string, kFile: string): Promise<void> {
  await ok('init', '--fixture', 'G1', '--dir', dir, '--world-id', worldId, '--lineage-id', lineageId);
  await ok('submit', '--dir', dir, '--as', 'pA', '--file', kFile);
  await ok('step', '--dir', dir, '--count', '4');
}

describe('AC-20: two independent worlds built from the same fixture', () => {
  it('each alone gives the G1 results; a reference to the other world is refused everywhere; mixing their material is refused', async () => {
    const base = tempDir();
    const X = join(base, 'x');
    const Y = join(base, 'y');
    const file = commandFiles();
    const fK1 = file('k1', k1());
    await Promise.all([worldAtTick4(X, 'w-x', 'l-x', fK1), worldAtTick4(Y, 'w-y', 'l-y', fK1)]);

    // ---- each world alone: the same A, k1, delta 1, tick 4 as G1 always gives. World identity is outside the hash domain.
    const [hx, hy] = (await Promise.all([ok('inspect', '--dir', X), ok('inspect', '--dir', Y)])).map((d) => d['head']);
    expect(hx).toEqual(hy);
    expect(hx).toMatchObject({ tick: '4', lastAccept: '1', lastDelta: '1' });
    expect((await ok('replay', '--dir', X, '--at-commit', '0'))['head']).toMatchObject(goldenHead(0));
    expect((await ok('replay', '--dir', X, '--at-commit', '1'))['head']).toMatchObject(goldenHead(1)); // accept k1, as in the golden baseline
    expect(GOLDEN.steps[0]!.code).toBe('ACCEPTED');
    const [rx, ry] = await Promise.all([
      ok('receipt', '--dir', X, '--as', 'pA', '--key', 'k1'),
      ok('receipt', '--dir', Y, '--as', 'pA', '--key', 'k1'),
    ]);
    expect(rx).toEqual(ry);
    expect(rx).toMatchObject({ receipt: { principalSeq: '1', status: 'waiting', pc: '1', deltaCount: '1' } });

    // ---- artefacts of both worlds
    const snapX = join(base, 'x.snapshot.json');
    const snapY = join(base, 'y.snapshot.json');
    const archX = join(base, 'x.archive');
    const archY = join(base, 'y.archive');
    await Promise.all([
      ok('snapshot', '--dir', X, '--out', snapX),
      ok('snapshot', '--dir', Y, '--out', snapY),
      ok('archive', '--dir', X, '--out', archX),
      ok('archive', '--dir', Y, '--out', archY),
    ]);

    // ---- `--world` of the other world: NOT_AVAILABLE on every command, and nothing happens
    const scratch = join(base, 'must-not-appear');
    const commands: string[][] = [
      ['init', '--fixture', 'G1', '--dir', join(scratch, 'w'), '--world-id', 'w-x'],
      ['step', '--dir', X, '--count', '1'],
      ['submit', '--dir', X, '--as', 'pA', '--file', file('k2', k2())],
      ['receipt', '--dir', X, '--as', 'pA', '--key', 'k1'],
      ['observe', '--dir', X, '--as', 'pA'],
      ['inspect', '--dir', X],
      ['inspect', '--dir', X, '--at-commit', '2'],
      ['snapshot', '--dir', X, '--out', join(scratch, 's.json')],
      ['archive', '--dir', X, '--out', join(scratch, 'a')],
      ['restore', '--archive', archX, '--into', join(scratch, 'r')],
      ['replay', '--dir', X, '--at-tick', '4'],
      ['replay', '--archive', archX, '--at-tick', '4'],
      ['verify', '--dir', X],
      ['verify', '--archive', archX],
      ['metrics', '--dir', X],
      ['run', '--dir', X, '--interval-ms', '50'],
    ];
    const answers = await Promise.all(commands.map((c) => mw(...c, '--world', 'w-y')));
    answers.forEach((r, i) => {
      expect({ exit: r.exit, out: r.out }, commands[i]!.join(' ')).toEqual({ exit: 2, out: NOT_AVAILABLE });
    });
    expect(existsSync(scratch)).toBe(false);
    expect((await ok('inspect', '--dir', X))['head']).toEqual(hx);
    // the right world passes the same gate
    expect((await mw('observe', '--dir', X, '--as', 'pA', '--world', 'w-x')).exit).toBe(0);

    // ---- restore X, then feed it Y's material
    const RX = join(base, 'x.restored');
    expect(await ok('restore', '--archive', archX, '--into', RX)).toMatchObject({ worldId: 'w-x', lineageId: 'l-x' });
    // Y's snapshot has the very same rows, roots and log head — and is still not X's
    for (const args of [
      ['replay', '--dir', RX, '--at-tick', '4', '--from-snapshot', snapY],
      ['verify', '--dir', RX, '--from-snapshot', snapY],
      ['replay', '--archive', archX, '--at-tick', '4', '--from-snapshot', snapY],
    ]) {
      const r = await mw(...args);
      expect({ exit: r.exit, out: r.out }, args.join(' ')).toEqual({ exit: 2, out: NOT_AVAILABLE });
    }
    expect((await ok('replay', '--dir', RX, '--at-tick', '4', '--from-snapshot', snapX))['basis']).toBe('snapshot');
    // Y's snapshot placed inside X's archive (file digests recomputed): refused by the world binding
    const mixedSnapshot = join(base, 'x-with-y-snapshot');
    cpSync(archX, mixedSnapshot, { recursive: true });
    writeFileSync(join(mixedSnapshot, 'snapshots/5.json'), readFileSync(join(archY, 'snapshots/5.json')));
    reseal(mixedSnapshot);
    const r1 = await mw('restore', '--archive', mixedSnapshot, '--into', join(base, 'r1'));
    expect({ exit: r1.exit, check: r1.out['check'] }).toEqual({ exit: 4, check: 'world' });
    // Y's commits after Y moved on (one more tick) placed inside X's archive: refused
    await ok('step', '--dir', Y, '--count', '1');
    const archY2 = join(base, 'y2.archive');
    await ok('archive', '--dir', Y, '--out', archY2);
    const mixedCommits = join(base, 'x-with-y-commits');
    cpSync(archX, mixedCommits, { recursive: true });
    writeFileSync(join(mixedCommits, 'history/commits.jsonl'), readFileSync(join(archY2, 'history/commits.jsonl')));
    const r2 = await mw('restore', '--archive', mixedCommits, '--into', join(base, 'r2'));
    expect({ exit: r2.exit, code: r2.out['code'] }).toEqual({ exit: 4, code: 'CORRUPT_HISTORY' });
    reseal(mixedCommits); // even with matching file digests the history does not end where X's manifest says
    const r3 = await mw('restore', '--archive', mixedCommits, '--into', join(base, 'r3'));
    expect({ exit: r3.exit, code: r3.out['code'] }).toEqual({ exit: 4, code: 'CORRUPT_HISTORY' });
    expect(['r1', 'r2', 'r3'].map((d) => existsSync(join(base, d)))).toEqual([false, false, false]);
    // FINDING: commit lines carry no world id (world identity is outside the hash domain, spec §6/§13.3).
    // While two worlds have byte-identical histories, their commits.jsonl files are the same bytes and
    // exchanging them changes nothing that could be detected or that matters; the binding is the manifest.
    expect(readFileSync(join(archX, 'history/commits.jsonl')).equals(readFileSync(join(archY, 'history/commits.jsonl')))).toBe(true);
  });
});

describe('AC-20: the season boundary and the wall clock', () => {
  it('a season that ended in the past: submit and step are WORLD_CLOSED (exit 2) and the tick stays', async () => {
    const dir = join(tempDir(), 'closed');
    const file = commandFiles();
    await ok('init', '--fixture', 'G1', '--dir', dir, '--season-ends-at', '2020-01-01T00:00:00Z');
    const s = await mw('submit', '--dir', dir, '--as', 'pA', '--file', file('k1', k1()));
    expect({ exit: s.exit, out: s.out }).toEqual({ exit: 2, out: { code: 'WORLD_CLOSED', retryable: false } });
    const t = await mw('step', '--dir', dir, '--count', '3');
    expect({ exit: t.exit, out: t.out }).toEqual({
      exit: 2,
      out: { code: 'WORLD_CLOSED', retryable: false, ticks: '0', tickBefore: '0', tickAfter: '0' },
    });
    expect((await ok('inspect', '--dir', dir))['head']).toMatchObject({ commitNo: '0', tick: '0' });
    // reading a closed world still works
    expect(await ok('observe', '--dir', dir, '--as', 'pA')).toMatchObject({ tick: '0' });
    const bad = await mw('init', '--fixture', 'G1', '--dir', join(tempDir(), 'x'), '--season-ends-at', 'next week');
    expect(bad.exit).toBe(2);
  });

  it('after the season end an accepted key still returns its receipt; only the wall clock moved, the tick did not', async () => {
    const dir = join(tempDir(), 'closing');
    const file = commandFiles();
    const fK1 = file('k1', k1());
    const endsAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 8000);
    await ok('init', '--fixture', 'G1', '--dir', dir, '--season-ends-at', endsAt.toISOString().replace('.000Z', 'Z'));
    const accepted = await ok('submit', '--dir', dir, '--as', 'pA', '--file', fK1);
    const ticked = await ok('step', '--dir', dir, '--count', '1');
    expect(Date.now(), 'the machine was too slow to act before the season end; the test cannot tell anything').toBeLessThan(endsAt.getTime());
    expect(accepted).toMatchObject({ code: 'ACCEPTED' });
    expect(ticked).toMatchObject({ tickAfter: '1' });
    const before = (await ok('inspect', '--dir', dir))['head'];

    // nothing runs; only real time passes
    await new Promise((r) => setTimeout(r, Math.max(0, endsAt.getTime() - Date.now()) + 300));
    expect((await ok('inspect', '--dir', dir))['head']).toEqual(before); // the tick did not advance by itself

    const again = await ok('submit', '--dir', dir, '--as', 'pA', '--file', fK1); // exit 0
    expect(again).toMatchObject({ code: 'DUPLICATE', receipt: { key: 'k1', principalSeq: '1', status: 'waiting', pc: '1', deltaCount: '1' } });
    const fresh = await mw('submit', '--dir', dir, '--as', 'pA', '--file', file('k2', k2()));
    expect({ exit: fresh.exit, out: fresh.out }).toEqual({ exit: 2, out: { code: 'WORLD_CLOSED', retryable: false } });
    const changed = await mw('submit', '--dir', dir, '--as', 'pA', '--file', file('k1b', k1().replace('"qty":"3"', '"qty":"4"')));
    expect(changed.out).toEqual({ code: 'WORLD_CLOSED', retryable: false });
    const step = await mw('step', '--dir', dir, '--count', '1');
    expect({ exit: step.exit, out: step.out }).toEqual({
      exit: 2,
      out: { code: 'WORLD_CLOSED', retryable: false, ticks: '0', tickBefore: '1', tickAfter: '1' },
    });
    expect((await ok('inspect', '--dir', dir))['head']).toEqual(before);
    expect(await ok('receipt', '--dir', dir, '--as', 'pA', '--key', 'k1')).toMatchObject({ receipt: again['receipt'] });
  });
});
