// Streaming archive and history I/O (architecture §11): no stage of archive,
// open, replay, verify or restore holds the whole history in memory or in one
// string. These tests pin the mechanics with small buffers and a driver that
// measures what each query returns; the memory ceiling itself is measured by
// large-history.test.ts (MW_LARGE=1).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { defaultRegistry } from '@mw/core';
import type { G1Params } from '@mw/core';
import { replay, verify } from '@mw/verify';
import { SqliteHistory, betterSqlite3Driver, createWorld, openArchive, openReader, openWriter, restoreArchive, writeArchive } from '../src/index.ts';
import type { SqlConnection, SqlDriver, SqlRow, SqlStatement, SqlValue } from '../src/index.ts';
import { openArchiveWith, writeArchiveWith } from '../src/archive.ts';
import { COMMITS, copyArchive, readArchiveFile, readCommitLines, reseal, toArchiveV11, writeArchiveFile } from './archive-tools.ts';
import { BASELINE_STEPS, G1_PARAMS, G1_SEED, SLOW_TEST_TIMEOUT_MS, controlRun, manifestFor, onCleanup, tempDir } from './helpers.ts';
import type { Control, ControlStep } from './helpers.ts';

/**
 * Params that admit ~200 KB commands (like the reviewer's E11 world, smaller): G1 with every
 * limit raised (the per-principal admission limits included, whatever they are called).
 */
const BIG_PARAMS = {
  ...G1_PARAMS,
  principals: { pA: ['A'] },
  limits: {
    ...Object.fromEntries(Object.keys(G1_PARAMS.limits).map((k) => [k, '100000'])),
    maxStages: '8',
    maxOpsPerStage: '20000',
    maxSpanTicks: '64',
    maxCommandBytes: '2000000',
    rootBudget: '1000000',
    tickBudget: '1000000',
  },
} as unknown as G1Params;

function bigCommand(i: number): string {
  const op = { kind: 'TRANSFER', to: 'B', resource: 'r'.repeat(64), qty: '1' };
  return JSON.stringify({ schema: 'command-v1', key: `k${String(i)}`, actor: 'A', expiresTick: '900', plan: [{ after: '0', ops: Array.from({ length: 2000 }, () => op) }] });
}

function worldOf(c: Control): string {
  const dir = tempDir();
  createWorld(dir, manifestFor(c.commits[0]!, c.env), c.commits[0]!, c.states[0]!, { fault: null });
  const w = openWriter(dir, { fault: null });
  for (const commit of c.commits.slice(1)) w.commit(commit);
  w.close();
  return dir;
}

/** A driver that records the largest amount of stored text returned by one query call. */
function measuringDriver(): { driver: SqlDriver; maxBytes: () => number } {
  let max = 0;
  const size = (rows: readonly SqlRow[]): number => {
    let n = 0;
    for (const r of rows) for (const v of Object.values(r)) if (typeof v === 'string') n += Buffer.byteLength(v);
    return n;
  };
  const wrapStatement = (s: SqlStatement): SqlStatement => ({
    run: (...p: readonly SqlValue[]) => s.run(...p),
    get: (...p: readonly SqlValue[]) => {
      const row = s.get(...p);
      if (row !== undefined) max = Math.max(max, size([row]));
      return row;
    },
    all: (...p: readonly SqlValue[]) => {
      const rows = s.all(...p);
      max = Math.max(max, size(rows));
      return rows;
    },
    iterate: (...p: readonly SqlValue[]) => s.iterate(...p),
  });
  const driver: SqlDriver = {
    name: betterSqlite3Driver.name,
    errorCode: (e) => betterSqlite3Driver.errorCode(e),
    open(path, options): SqlConnection {
      const conn = betterSqlite3Driver.open(path, options);
      return new Proxy(conn, {
        get(target, prop) {
          if (prop === 'prepare') return (sql: string) => wrapStatement(target.prepare(sql));
          const value: unknown = Reflect.get(target, prop);
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
  return { driver, maxBytes: () => max };
}

// a long history (big commits): over a minute under the whole suite's load
describe('commits are read from a database in pages bounded by size, not only by count', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  // 40 commands of ~230 KB: profile v2 records each body once (in the inbox after-image), v1 recorded it twice
  const steps: ControlStep[] = Array.from({ length: 40 }, (_, i) => ({ accept: ['pA', bigCommand(i)] as const }));
  const big = controlRun(steps, BIG_PARAMS, G1_SEED);
  const commitBytes = big.commits.slice(1).map((c) => Buffer.byteLength(canonicalize({ hash: c.hash, prevHash: c.prevHash, record: c.record, deltas: c.deltas })));
  const total = commitBytes.reduce((a, b) => a + b, 0);
  const largest = Math.max(...commitBytes);

  it('replay and verify over SqliteHistory never fetch much more than one page budget (4 MiB) at once', () => {
    expect(total).toBeGreaterThan(8 * 1024 * 1024); // the whole history is well beyond one page
    const dir = worldOf(big);
    const m = measuringDriver();
    const reader = openReader(dir, { driver: m.driver });
    onCleanup(() => reader.close());
    const result = reader.withReadSnapshot((view) => verify(new SqliteHistory(view), defaultRegistry()));
    expect(result).toMatchObject({ ok: true, verifiedCommits: '41' });
    expect(m.maxBytes()).toBeLessThanOrEqual(4 * 1024 * 1024 + 2 * largest);
  });

  it('writeArchive reads the history page by page too, and the archive round-trips', () => {
    const dir = worldOf(big);
    const m = measuringDriver();
    const out = join(tempDir(), 'gen');
    writeArchive(dir, out, { driver: m.driver });
    expect(m.maxBytes()).toBeLessThanOrEqual(4 * 1024 * 1024 + 2 * largest);
    const opened = openArchive(out);
    expect(verify(opened.history, defaultRegistry())).toMatchObject({ ok: true, verifiedCommits: '41' });
    expect(restoreArchive(out, join(tempDir(), 'restored')).head).toEqual(big.heads.at(-1));
  });
});

describe('archives are read line by line, whatever the buffer and block sizes', () => {
  const control = controlRun(BASELINE_STEPS);

  /** The baseline archive in each layout: arch-v1.2 in 1 MiB blocks, arch-v1.2 in 97-byte blocks (lines span many blocks), arch-v1.1. */
  function archives(): { name: string; dir: string }[] {
    const world = worldOf(control);
    const big = join(tempDir(), 'gen');
    writeArchive(world, big);
    const tiny = join(tempDir(), 'gen');
    writeArchiveWith(world, tiny, {}, { blockBytes: 97 });
    const v11 = copyArchive(big, join(tempDir(), 'gen'));
    toArchiveV11(v11);
    return [
      { name: 'v1.2', dir: big },
      { name: 'v1.2 tiny blocks', dir: tiny },
      { name: 'v1.1', dir: v11 },
    ];
  }

  it('tiny scan chunks, read windows and gzip blocks give exactly the commits of the file, in any access order', () => {
    const all = archives();
    // the same content in every layout; only the block size changes the compressed bytes
    const content = readArchiveFile(all[0]!.dir, COMMITS);
    expect(readArchiveFile(all[1]!.dir, COMMITS).equals(content)).toBe(true);
    expect(readArchiveFile(all[2]!.dir, 'history/commits.jsonl').equals(content)).toBe(true);
    expect(readFileSync(join(all[1]!.dir, COMMITS)).length).toBeGreaterThan(readFileSync(join(all[0]!.dir, COMMITS)).length);
    for (const { name, dir } of all) {
      const lines = readCommitLines(dir);
      for (const io of [
        { chunkBytes: 7, windowBytes: 13 }, // lines span many chunks; every window is smaller than a line
        { chunkBytes: 1 << 20, windowBytes: 1 << 20 }, // the whole file in one chunk and one window
        { chunkBytes: 1000, windowBytes: 3000 },
      ]) {
        const opened = openArchiveWith(dir, {}, io);
        const h = opened.history;
        expect(h.lastCommitNo()).toBe(8n);
        for (const n of [8, 0, 3, 4, 4, 2, 7, 1, 5, 6]) expect(canonicalize(h.commit(BigInt(n))), `${name} ${JSON.stringify(io)} commit ${String(n)}`).toBe(canonicalize(lines[n]));
        expect(h.commit(9n)).toBeUndefined();
        expect(replay(h, { resume: true }).head).toEqual(control.heads[8]);
        expect(verify(h, defaultRegistry())).toMatchObject({ ok: true, verifiedCommits: '9' });
        expect(opened.commits.map((c) => c.hash)).toEqual(control.commits.map((c) => c.hash)); // the compatibility array view still works
      }
      expect(restoreArchive(dir, join(tempDir(), 'restored')).head, name).toEqual(control.heads[8]);
    }
  });

  it('damage is still found and named with tiny chunks (arch-v1.1)', () => {
    const out = join(tempDir(), 'gen');
    writeArchive(worldOf(control), out);
    toArchiveV11(out);
    const path = join(out, 'history/commits.jsonl');
    const good = readFileSync(path);
    // the last line feed missing, digests recomputed
    writeFileSync(path, good.subarray(0, good.length - 1));
    reseal(out);
    expect(() => openArchiveWith(out, {}, { chunkBytes: 5, windowBytes: 11 })).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', check: 'commits' }));
    // one byte changed in the middle of a line that spans chunks
    const flipped = Buffer.from(good);
    flipped[1500] = flipped[1500]! ^ 1;
    writeFileSync(path, flipped);
    reseal(out);
    expect(() => openArchiveWith(out, {}, { chunkBytes: 5, windowBytes: 11 })).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY' }));
    // the digest check still comes first when the manifest was not re-sealed
    writeFileSync(path, good);
    reseal(out);
    flipped[1500] = good[1500]!;
    flipped[20] = flipped[20]! ^ 1;
    writeFileSync(path, flipped);
    expect(() => openArchiveWith(out, {}, { chunkBytes: 5, windowBytes: 11 })).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', check: 'digest' }));
  });

  it('damage of the content of a compressed history is found after its file digest, block by block (arch-v1.2)', () => {
    const out = join(tempDir(), 'gen');
    writeArchiveWith(worldOf(control), out, {}, { blockBytes: 97 });
    const good = readArchiveFile(out, COMMITS);
    // the last line feed missing; file and content digests recomputed
    writeArchiveFile(out, COMMITS, good.subarray(0, good.length - 1));
    reseal(out);
    expect(() => openArchiveWith(out, {}, { windowBytes: 11 })).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', check: 'commits' }));
    // one byte changed in the middle of a line that spans blocks
    const flipped = Buffer.from(good);
    flipped[1500] = flipped[1500]! ^ 1;
    writeArchiveFile(out, COMMITS, flipped);
    reseal(out);
    expect(() => openArchiveWith(out, {}, { windowBytes: 11 })).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY' }));
    // the file's own length and digest come first when the manifest was not re-sealed (the compressed length may change too)
    writeArchiveFile(out, COMMITS, good);
    reseal(out);
    writeArchiveFile(out, COMMITS, flipped);
    expect(() => openArchiveWith(out, {}, {})).toThrow(expect.objectContaining({ code: 'CORRUPT_HISTORY', check: expect.stringMatching(/^(length|digest)$/) }));
  });
});