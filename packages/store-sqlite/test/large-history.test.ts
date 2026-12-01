// Memory ceiling of archive / verify / restore on large histories (architecture §11:
// "archive/restore held the whole history in memory and ran out of heap at ~600 MB").
//
// Opt-in: MW_LARGE=1 (a few minutes; MW_LARGE_REPORT=<file> also writes the figures
// there, since the test runner may not show console output). Two histories are built, a small and a
// large one (MW_LARGE_SMALL / MW_LARGE_BIG ticks, default 25,000 and 150,000 —
// about 16 MB and 100 MB of commits.jsonl, i.e. thousands of times the §7
// fixtures), and every phase runs in its own child process that reports its peak
// RSS. Streaming means the peak does not follow the history: it may grow by a
// small fraction of the history growth, never by a multiple of it.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { genesis, makeEnv, tick } from '@mw/core';
import { createWorld, openWriter } from '../src/index.ts';
import { G1_PARAMS, G1_SEED, K1_TEXT, K2_TEXT, controlRun, manifestFor, spawnTs, tempDir } from './helpers.ts';

const LARGE = process.env['MW_LARGE'] === '1';
const HISTORY_CHILD = new URL('./children/history-child.ts', import.meta.url);
const MB = 1024 * 1024;

/** A world of the §7 accepts followed by `ticks` ticks, written without per-commit fsync (test setup only). */
function buildWorld(ticks: number): string {
  const dir = tempDir('mw-large-');
  const env = makeEnv(G1_SEED, G1_PARAMS);
  const g = genesis(env);
  createWorld(dir, manifestFor(g.commit, env), g.commit, g.state, { fault: null });
  const w = openWriter(dir, { fault: null });
  (w as unknown as { conn: { exec(sql: string): void } }).conn.exec('PRAGMA synchronous = OFF');
  const head = controlRun([{ accept: ['pA', K1_TEXT] }, { accept: ['pA', K2_TEXT] }]);
  for (const c of head.commits.slice(1)) w.commit(c);
  let state = head.states.at(-1)!;
  for (let i = 0; i < ticks; i++) {
    const r = tick(state, env);
    state = r.state;
    w.commit(r.commit);
  }
  (w as unknown as { conn: { exec(sql: string): void } }).conn.exec('PRAGMA synchronous = FULL');
  w.close();
  return dir;
}

type Phase = { phase: string; ok: boolean; detail: string; ms: number; maxRssMB: number };

async function runPhase(args: string[]): Promise<Phase> {
  const child = spawnTs(HISTORY_CHILD, args);
  const line = await child.waitForLine((l) => l.startsWith('{'), 30 * 60_000);
  await child.exited();
  return JSON.parse(line) as Phase;
}

async function measure(ticks: number): Promise<{ ticks: number; historyMB: number; compressedMB: number; phases: Phase[] }> {
  const world = buildWorld(ticks);
  const archive = join(tempDir('mw-large-'), 'gen');
  const into = join(tempDir('mw-large-'), 'restored');
  const phases = [await runPhase(['verify-db', world]), await runPhase(['archive', world, archive])];
  // the size of the history itself (the decompressed content of history/commits.jsonl.gz); the file on disk is far smaller
  const entry = (JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8')) as { files: { path: string; bytes: string; content: { bytes: string } }[] }).files.find((f) => f.path === 'history/commits.jsonl.gz');
  const historyMB = Number(entry?.content.bytes ?? '0') / MB;
  const compressedMB = statSync(join(archive, 'history/commits.jsonl.gz')).size / MB;
  phases.push(await runPhase(['verify', archive]), await runPhase(['restore', archive, into]));
  return { ticks, historyMB, compressedMB, phases };
}

describe.runIf(LARGE)('large histories stream (MW_LARGE=1)', () => {
  it(
    'peak RSS of verify, archive, open+verify and restore stays roughly flat as the history grows',
    async () => {
      const small = await measure(Number(process.env['MW_LARGE_SMALL'] ?? '25000'));
      const big = await measure(Number(process.env['MW_LARGE_BIG'] ?? '150000'));
      const report = [small, big].map(
        (run) =>
          `[large-history] ${String(run.ticks)} ticks, commits.jsonl ${run.historyMB.toFixed(1)} MB (${run.compressedMB.toFixed(1)} MB compressed): ` +
          run.phases.map((p) => `${p.phase} ${String(p.maxRssMB)} MB peak RSS, ${(p.ms / 1000).toFixed(1)} s${p.ok ? '' : ` FAILED ${p.detail}`}`).join('; '),
      );
      for (const line of report) console.log(line);
      const reportFile = process.env['MW_LARGE_REPORT'];
      if (reportFile !== undefined && reportFile !== '') writeFileSync(reportFile, `${report.join('\n')}\n`);
      const growthMB = big.historyMB - small.historyMB;
      expect(growthMB).toBeGreaterThan(50);
      for (let i = 0; i < big.phases.length; i++) {
        const s = small.phases[i]!;
        const b = big.phases[i]!;
        expect(s.ok && b.ok, `${b.phase}: ${s.detail} / ${b.detail}`).toBe(true);
        // a streaming phase may grow by a small fraction of the history growth; the old code grew by 15-20x of it
        expect(b.maxRssMB - s.maxRssMB, `${b.phase} peak RSS growth`).toBeLessThan(0.25 * growthMB + 32);
        expect(b.maxRssMB, `${b.phase} peak RSS`).toBeLessThan(512);
      }
    },
    60 * 60_000,
  );
});
