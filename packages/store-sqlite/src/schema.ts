// Physical schema (architecture §4.1).
import type { SqlConnection } from './driver.ts';
import { StoreError } from './errors.ts';

export const DB_FILE = 'world.db';

/** Version of the physical layout below, stored in meta['schema']. */
export const STORE_SCHEMA = 'mw-store-v1';

/** WAL-reset fix; older libraries are refused (architecture §1). */
export const MIN_SQLITE_VERSION = '3.51.3';

export const META_SCHEMA = 'schema';
export const META_MANIFEST = 'manifest';
/** Unicode version of the runtime that created the world (profile §12, NFC tables). */
export const META_UNICODE = 'unicode';

/**
 * Deviations from the table list of architecture §4.1, all outside the hash domain:
 *  - delta.commit_no is DEFERRABLE INITIALLY DEFERRED: the prescribed write
 *    order puts delta rows before their commit_log row, which an immediate
 *    foreign key would reject. The constraint is still enforced at COMMIT.
 *  - index delta_commit, so that readCommits does not scan the delta table.
 *  - ops_tick.lag_ms, because the runner must record how late each pulse ran.
 */
export const SCHEMA_SQL = `
CREATE TABLE meta(
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE head(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  commit_no INTEGER NOT NULL,
  tick INTEGER NOT NULL,
  last_accept INTEGER NOT NULL,
  last_delta INTEGER NOT NULL,
  enqueue_seq INTEGER NOT NULL,
  rules TEXT NOT NULL,
  state_root TEXT NOT NULL,
  control_root TEXT NOT NULL,
  log_head TEXT NOT NULL
);
CREATE TABLE "row"(
  domain TEXT NOT NULL,
  tbl TEXT NOT NULL,
  k TEXT NOT NULL,
  v TEXT NOT NULL,
  PRIMARY KEY(domain, tbl, k)
) WITHOUT ROWID;
CREATE TABLE commit_log(
  commit_no INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  tick_before INTEGER NOT NULL,
  tick_after INTEGER NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  prev_hash TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE TABLE delta(
  delta_seq INTEGER PRIMARY KEY,
  commit_no INTEGER NOT NULL REFERENCES commit_log(commit_no) DEFERRABLE INITIALLY DEFERRED,
  tick INTEGER NOT NULL,
  digest TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX delta_commit ON delta(commit_no);
CREATE TABLE ops_tick(
  tick INTEGER PRIMARY KEY,
  wall_ms INTEGER,
  duration_us INTEGER,
  executed INTEGER,
  deferred INTEGER,
  queue_len INTEGER,
  lag_ms INTEGER
);
`;

function versionParts(v: string): bigint[] {
  if (!/^[0-9]+(\.[0-9]+)*$/.test(v)) throw new StoreError('UNSUPPORTED_SQLITE', `unparsable SQLite version "${v}"`);
  return v.split('.').map((p) => BigInt(p));
}

/** Numeric comparison of dotted versions: <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0n) - (y[i] ?? 0n);
    if (d !== 0n) return d < 0n ? -1 : 1;
  }
  return 0;
}

/** Startup guard: refuse to use a SQLite library older than MIN_SQLITE_VERSION. Returns the version. */
export function assertSqliteVersion(conn: SqlConnection, minimum: string = MIN_SQLITE_VERSION): string {
  const row = conn.prepare('SELECT sqlite_version() AS v').get();
  const version = row?.['v'];
  if (typeof version !== 'string') throw new StoreError('UNSUPPORTED_SQLITE', 'cannot read sqlite_version()');
  if (compareVersions(version, minimum) < 0) {
    throw new StoreError('UNSUPPORTED_SQLITE', `SQLite ${version} is older than the required ${minimum}`);
  }
  return version;
}

function pragmaValue(conn: SqlConnection, name: string): string {
  const row = conn.prepare(`PRAGMA ${name}`).get();
  const v = row === undefined ? undefined : Object.values(row)[0];
  return typeof v === 'bigint' || typeof v === 'string' ? v.toString() : '';
}

/** Connection setup of a writer: WAL, synchronous=FULL (explicit), foreign keys on. Verified by reading back. */
export function configureWriter(conn: SqlConnection): void {
  conn.exec('PRAGMA journal_mode = WAL');
  conn.exec('PRAGMA synchronous = FULL');
  conn.exec('PRAGMA foreign_keys = ON');
  const journal = pragmaValue(conn, 'journal_mode');
  const sync = pragmaValue(conn, 'synchronous');
  const fk = pragmaValue(conn, 'foreign_keys');
  if (journal !== 'wal' || sync !== '2' || fk !== '1') {
    throw new StoreError(
      'UNSUPPORTED_STORE',
      `connection setup failed: journal_mode=${journal} synchronous=${sync} foreign_keys=${fk}`,
    );
  }
}

/** Connection setup of a reader. */
export function configureReader(conn: SqlConnection): void {
  conn.exec('PRAGMA query_only = ON');
}
