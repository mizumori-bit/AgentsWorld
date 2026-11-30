// `mw metrics`: raw operational figures of a world directory (spec §10, AC-16 inputs).
// Everything here is outside the hash domain and read through a read-only connection.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ARCHIVE_MANIFEST, DB_FILE, openReader } from '@mw/store-sqlite';
import type { OpsTick } from '@mw/store-sqlite';

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Nearest-rank percentile of an ascending list (0 for an empty one). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

export function summarizeOps(ops: readonly OpsTick[]): {
  ticks: number;
  durationMs: { p50: number; p95: number; p99: number; max: number };
  lagMs: { samples: number; late: number; p95: number; max: number };
  executed: string;
  maxDeferred: string;
  maxQueueLen: string;
} {
  const durations = ops.map((o) => Number(o.durationUs) / 1000).sort((a, b) => a - b);
  const lags = ops.flatMap((o) => (o.lagMs === null ? [] : [Number(o.lagMs)])).sort((a, b) => a - b);
  const max = (xs: readonly bigint[]): bigint => xs.reduce((m, x) => (x > m ? x : m), 0n);
  return {
    ticks: ops.length,
    durationMs: {
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      p99: percentile(durations, 99),
      max: durations.at(-1) ?? 0,
    },
    lagMs: { samples: lags.length, late: lags.filter((l) => l > 0).length, p95: percentile(lags, 95), max: lags.at(-1) ?? 0 },
    executed: ops.reduce((sum, o) => sum + o.executed, 0n).toString(),
    maxDeferred: max(ops.map((o) => o.deferred)).toString(),
    maxQueueLen: max(ops.map((o) => o.queueLen)).toString(),
  };
}

/** Snapshot files and published archives kept under the conventional subdirectories of the world directory. */
function generations(dir: string): { snapshots: string[]; archives: string[] } {
  const list = (sub: string, keep: (name: string) => boolean): string[] => {
    const path = join(dir, sub);
    if (!existsSync(path)) return [];
    return readdirSync(path)
      .filter(keep)
      .sort();
  };
  return {
    snapshots: list('snapshots', (name) => name.endsWith('.json')),
    archives: list('archives', (name) => existsSync(join(dir, 'archives', name, ARCHIVE_MANIFEST))),
  };
}

export type StoredMetrics = ReturnType<typeof collectMetrics>;

/** Figures that can be read from the files and the database alone (no running process needed). */
export function collectMetrics(dir: string): {
  worldId: string;
  head: { commitNo: string; tick: string; lastAccept: string; lastDelta: string };
  bytes: { db: number; wal: number; shm: number; total: number };
  counts: { rows: string; commits: string; deltas: string; opsTicks: string };
  logicalBytes: { tables: { [table: string]: string }; commitLog: string; delta: string };
  pageBytes: { [name: string]: string } | null;
  ticks: ReturnType<typeof summarizeOps>;
  queue: { pending: number; dueNow: number; oldestPendingAgeTicks: string };
  generations: { snapshots: string[]; archives: string[] };
} {
  const reader = openReader(dir);
  try {
    const db = join(reader.dir, DB_FILE);
    const bytes = { db: fileBytes(db), wal: fileBytes(`${db}-wal`), shm: fileBytes(`${db}-shm`), total: 0 };
    bytes.total = bytes.db + bytes.wal + bytes.shm;
    return reader.withReadSnapshot((view) => {
      const head = view.readHead();
      const tick = BigInt(head.tick);
      const pending = view.rows('job').filter((j) => j.row.status === 'pending');
      const due = pending.map((j) => BigInt(j.row.dueTick)).filter((d) => d <= tick);
      const oldest = due.reduce((m, d) => (d < m ? d : m), tick);
      const counts = view.counts();
      const logical = view.logicalBytes();
      const pages = view.storageBytes();
      const strings = (o: { [k: string]: bigint }): { [k: string]: string } =>
        Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.toString()]));
      return {
        worldId: view.readManifest().worldId,
        head: { commitNo: head.commitNo, tick: head.tick, lastAccept: head.lastAccept, lastDelta: head.lastDelta },
        bytes,
        counts: {
          rows: counts.rows.toString(),
          commits: counts.commits.toString(),
          deltas: counts.deltas.toString(),
          opsTicks: counts.opsTicks.toString(),
        },
        logicalBytes: { tables: strings(logical.tables), commitLog: logical.commitLog.toString(), delta: logical.delta.toString() },
        pageBytes: pages === null ? null : strings(pages),
        ticks: summarizeOps(view.readOpsTicks()),
        // "age" of a pending job: ticks since it became due (a job that is due in the future has age 0)
        queue: { pending: pending.length, dueNow: due.length, oldestPendingAgeTicks: (tick - oldest).toString() },
        generations: generations(reader.dir),
      };
    });
  } finally {
    reader.close();
  }
}
