// Short soak harness (spec §8 AC-16 inputs). NOT the 24-hour run: it produces the
// same raw figures over seconds or minutes so that the measurement itself can be
// checked and repeated.
//
//   npm run soak -- [--profile empty|deltas] [--seconds 60] [--ticks N] [--interval-ms 1000]
//                   [--readers 5] [--reader-period-ms 200] [--dir D]
//
//   empty   mostly-empty ticks: one small command every 20 ticks
//   deltas  about 10 deltas per tick: ten one-transfer commands submitted every pulse
//
// During the run: 5 reader processes read head + all rows + recomputed roots,
// and half-way one WAL checkpoint and one archive are taken. Output: one JSON document.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { defaultRegistry } from '@mw/core';
import { WorldEngine, initWorld } from '@mw/engine';
import type { AcceptResponse } from '@mw/engine';
import { DB_FILE, SqliteHistory, openReader, writeArchive } from '@mw/store-sqlite';
import { verify } from '@mw/verify';
import { collectMetrics } from '../src/metrics.ts';

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'empty' },
    seconds: { type: 'string', default: '60' },
    ticks: { type: 'string' },
    'interval-ms': { type: 'string', default: '1000' },
    readers: { type: 'string', default: '5' },
    'reader-period-ms': { type: 'string', default: '200' },
    dir: { type: 'string' },
  },
  strict: true,
});
const profile = values.profile;
if (profile !== 'empty' && profile !== 'deltas') throw new Error('--profile must be empty or deltas');
const seconds = Number(values.seconds);
const maxTicks = values.ticks === undefined ? Infinity : Number(values.ticks);
const intervalMs = Number(values['interval-ms']);
const readerCount = Number(values.readers);
const readerPeriodMs = Number(values['reader-period-ms']);

const base = values.dir ?? mkdtempSync(join(tmpdir(), 'mw-soak-'));
const dir = join(base, 'world');
const archiveDir = join(base, 'archive-mid');

// Per-principal limits (profile v2 §6.4) at 16 so that the deltas profile's 5 commands per
// principal per pulse are all admitted, as they were under v1's world-wide limit of 16 per tick:
// the load, and therefore the record volume, stays comparable between the profiles.
const PARAMS = {
  schema: 'g1-params-v2',
  width: '3',
  height: '2',
  resource: 'grain',
  balances: { A: '1000000000000', B: '1000000000000', G: '0' },
  lifespanEnd: '1000000000',
  principals: { pA: ['A'], pB: ['B'] },
  limits: {
    maxStages: '8',
    maxOpsPerStage: '8',
    maxSpanTicks: '64',
    maxCommandBytes: '8192',
    rootBudget: '128',
    tickBudget: '128',
    maxLiveOrdersPerPrincipal: '16',
    maxAdmissionsPerPrincipalPerTick: '16',
  },
};

const fileBytes = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};
const dirBytes = (path: string): number =>
  readdirSync(path, { withFileTypes: true }).reduce((sum, e) => sum + (e.isDirectory() ? dirBytes(join(path, e.name)) : fileBytes(join(path, e.name))), 0);

const { manifest } = initWorld(dir, { seed: '0'.repeat(64), params: PARAMS, worldId: 'w-soak', lineageId: 'l-soak', fault: null });
const engine = WorldEngine.open(dir, { registry: defaultRegistry(), fault: null });
const before = collectMetrics(dir);

// ---- readers (separate processes)
type ReaderSummary = { reads: number; boundariesSeen: number; failures: number; readMs: { p50: number; p95: number; max: number } };
const readerScript = fileURLToPath(new URL('./soak-reader.ts', import.meta.url));
const readers = Array.from({ length: readerCount }, () => {
  const child = spawn(process.execPath, ['--import', 'tsx', readerScript, dir, String(readerPeriodMs)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    out += chunk;
  });
  const summary = new Promise<ReaderSummary | null>((resolve) => {
    child.on('close', () => {
      try {
        resolve(JSON.parse(out) as ReaderSummary);
      } catch {
        resolve(null);
      }
    });
  });
  return { child, summary };
});

// ---- load
const responses: { [code: string]: number } = {};
let sequence = 0;
let acceptQueueMax = 0;
const count = (r: AcceptResponse): void => {
  responses[r.code] = (responses[r.code] ?? 0) + 1;
};
function transfer(principal: 'pA' | 'pB', tick: number): string {
  sequence += 1;
  const [actor, to] = principal === 'pA' ? ['A', 'B'] : ['B', 'A'];
  return JSON.stringify({
    schema: 'command-v1',
    key: `s${String(sequence)}`,
    actor,
    expiresTick: String(tick + 16),
    plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to, resource: 'grain', qty: '1' }] }],
  });
}
let pulses = 0;
function load(): void {
  pulses += 1;
  const tick = Number(engine.head().tick);
  const batch: ('pA' | 'pB')[] =
    profile === 'deltas' ? ['pA', 'pB', 'pA', 'pB', 'pA', 'pB', 'pA', 'pB', 'pA', 'pB'] : pulses % 20 === 1 ? ['pA'] : [];
  for (const principal of batch) {
    void engine.submit({ worldId: manifest.worldId, principalId: principal, rawBody: transfer(principal, tick) }).then(count);
  }
  const status = engine.status();
  if (status.code === 'OK' && status.queueLength > acceptQueueMax) acceptQueueMax = status.queueLength;
}

// ---- samplers
let maxWalBytes = 0;
const walPath = join(dir, `${DB_FILE}-wal`);
const sampler = setInterval(() => {
  const wal = fileBytes(walPath);
  if (wal > maxWalBytes) maxWalBytes = wal;
}, 50);

let mid: Record<string, unknown> | null = null;
function midRun(): void {
  const walBefore = fileBytes(walPath);
  let t = performance.now();
  const checkpoint = engine.checkpoint();
  const checkpointMs = performance.now() - t;
  t = performance.now();
  const archived = writeArchive(dir, archiveDir, { registry: defaultRegistry() });
  const archiveMs = performance.now() - t;
  mid = {
    atTick: engine.head().tick,
    checkpoint: { ...checkpoint, ms: checkpointMs, walBytesBefore: walBefore, walBytesAfter: fileBytes(walPath) },
    archive: { ms: archiveMs, lastCommitNo: archived.manifest.lastCommitNo, bytes: dirBytes(archiveDir), manifestDigest: archived.manifestDigest },
    oldestPendingAgeTicks: collectMetrics(dir).queue.oldestPendingAgeTicks,
  };
}

const startedAt = performance.now();
await engine.run({ intervalMs });
const loader = setInterval(load, intervalMs);
load();

await new Promise<void>((resolve) => {
  const watch = setInterval(() => {
    const elapsed = (performance.now() - startedAt) / 1000;
    const ticks = Number(engine.head().tick);
    if (mid === null && (elapsed >= seconds / 2 || ticks >= maxTicks / 2)) midRun();
    if (elapsed >= seconds || ticks >= maxTicks) {
      clearInterval(watch);
      resolve();
    }
  }, 20);
});
clearInterval(loader);
await engine.whenIdle();
const status = engine.status();
await engine.stop();
clearInterval(sampler);
const wallSeconds = (performance.now() - startedAt) / 1000;

for (const r of readers) r.child.stdin.write('stop\n');
const readerSummaries = await Promise.all(readers.map((r) => r.summary));
engine.close();

// ---- results
const after = collectMetrics(dir);
const ticks = Number(after.head.tick);
const perTick = (a: string | number, b: string | number): number => (ticks === 0 ? 0 : Math.round(((Number(a) - Number(b)) / ticks) * 100) / 100);
const group = (m: typeof after, tables: readonly string[]): number => tables.reduce((sum, t) => sum + Number(m.logicalBytes.tables[t] ?? '0'), 0);
const STATE = ['actor', 'balance', 'body', 'cell'];
const CONTROL = ['authority', 'clock', 'counters', 'decision', 'inbox', 'job', 'order', 'principal', 'rules'];

const verifyStarted = performance.now();
const reader = openReader(dir);
const verified = reader.withReadSnapshot((view) => verify(new SqliteHistory(view), defaultRegistry()));
reader.close();
const verifyMs = performance.now() - verifyStarted;

const cpu = cpus();
const report = {
  harness: 'mw soak (short run; not the 24-hour AC-16 measurement)',
  profile,
  config: { seconds, intervalMs, readers: readerCount, readerPeriodMs, maxTicks: Number.isFinite(maxTicks) ? maxTicks : null },
  machine: {
    platform: `${process.platform}-${process.arch}`,
    cpu: cpu[0]?.model ?? 'unknown',
    logicalCpus: cpu.length,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    node: process.version,
    sqlite: status.code === 'OK' ? status.sqlite : null,
    volume: dir.slice(0, 3),
  },
  wallSeconds: Math.round(wallSeconds * 100) / 100,
  ticks,
  commits: after.counts.commits,
  deltas: after.counts.deltas,
  deltasPerTick: perTick(after.counts.deltas, 0),
  submissions: responses,
  tickMs: after.ticks.durationMs,
  lagMs: after.ticks.lagMs,
  runner: status.code === 'OK' ? status.runner : null,
  maxWalBytes,
  bytes: after.bytes,
  bytesPerTick: {
    stateRows: perTick(group(after, STATE), group(before, STATE)),
    controlRows: perTick(group(after, CONTROL), group(before, CONTROL)),
    commitLog: perTick(after.logicalBytes.commitLog, before.logicalBytes.commitLog),
    delta: perTick(after.logicalBytes.delta, before.logicalBytes.delta),
    dbFile: perTick(after.bytes.db, before.bytes.db),
  },
  queue: {
    acceptQueueMax,
    maxPendingJobs: after.ticks.maxQueueLen,
    maxDeferredJobs: after.ticks.maxDeferred,
    oldestPendingAgeTicksMid: (mid as { oldestPendingAgeTicks?: string } | null)?.oldestPendingAgeTicks ?? null,
    oldestPendingAgeTicksEnd: after.queue.oldestPendingAgeTicks,
    pendingAtEnd: after.queue.pending,
  },
  midRun: mid,
  readers: readerSummaries,
  verifyAfter: { code: verified.code, verifiedCommits: verified.verifiedCommits, ms: Math.round(verifyMs) },
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (values.dir === undefined) rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
