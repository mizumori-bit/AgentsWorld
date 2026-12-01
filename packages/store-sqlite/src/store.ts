// The canonical row store on SQLite (architecture §4): one world per directory,
// one commit per transaction, readers on their own read-only connections.
//
// No rule is evaluated here. Every row that is written comes out of a
// CommitBundle produced by @mw/core.
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CanonError, canonicalize, compareUtf8, parseStrict, quoteString, sha256Hex } from '@mw/canon';
import type { CValue } from '@mw/canon';
import {
  CorruptHistoryError,
  DOMAIN_TABLES,
  InvariantError,
  WorldState,
  ZERO_HASH,
  commitHashOf,
  deltaDigestOf,
  domainOf,
  isTableName,
} from '@mw/core';
import type {
  CommitBundle,
  CommitRecord,
  DeltaRecord,
  Domain,
  Head,
  Key,
  KeyedRow,
  Row,
  RowChange,
  RowReader,
  TableName,
  TableRows,
} from '@mw/core';
import { betterSqlite3Driver } from './better-sqlite3-driver.ts';
import { isConstraint } from './driver.ts';
import type { SqlConnection, SqlDriver, SqlRow, SqlStatement } from './driver.ts';
import { StoreError, messageOf } from './errors.ts';
import { faultHookFromEnv } from './fault.ts';
import type { FaultHook } from './fault.ts';
import { WriterLock } from './lock.ts';
import { ensureDirectory, fsyncDirectory, fsyncFile } from './target.ts';
import { manifestText, parseManifest, validateManifest } from './manifest.ts';
import type { WorldManifest } from './manifest.ts';
import {
  DB_FILE,
  META_MANIFEST,
  META_SCHEMA,
  META_UNICODE,
  SCHEMA_SQL,
  STORE_SCHEMA,
  assertSqliteVersion,
  configureReader,
  configureWriter,
} from './schema.ts';

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type StoreOptions = {
  /** SQL adapter (default: better-sqlite3). */
  readonly driver?: SqlDriver;
  /**
   * Fault hook called at every fault point of every commit. Default: the
   * hard-kill hook selected by the MW_FAULT environment variable, if set.
   * Pass null to disable fault injection regardless of the environment.
   */
  readonly fault?: FaultHook | null;
};

/** One stored row in its stored (canonical text) form. */
export type StoredRow = {
  readonly domain: Domain;
  readonly table: TableName;
  /** C1(key) */
  readonly keyC1: string;
  /** C1(row) */
  readonly rowC1: string;
};

/** Every row of both domains at one head, per table in C1(key) byte order (snapshot shape of architecture §4.4). */
export type WorldDump = {
  readonly head: Head;
  readonly state: { readonly [table: string]: readonly (readonly [Key, Row])[] };
  readonly control: { readonly [table: string]: readonly (readonly [Key, Row])[] };
};

/** One row of ops_tick: operational metrics of one tick. Outside the hash domain. */
export type OpsTick = {
  readonly tick: bigint;
  /** UTC wall clock at the start of the tick, milliseconds since the Unix epoch. */
  readonly wallMs: bigint;
  /** Monotonic duration of the whole tick call, COMMIT included, in microseconds. */
  readonly durationUs: bigint;
  /** Jobs processed by the tick (length of record.executed). */
  readonly executed: bigint;
  /** Pending jobs that were due at this tick and were held back. */
  readonly deferred: bigint;
  /** Pending jobs left after the tick. */
  readonly queueLen: bigint;
  /** How late the pulse ran, in milliseconds (null for ticks not driven by the real-time runner). */
  readonly lagMs: bigint | null;
};

/** Result of a WAL checkpoint. `busy` means a reader or writer kept it from completing. */
export type WalCheckpoint = { readonly busy: boolean; readonly walFrames: string; readonly checkpointedFrames: string };

export type StoreIntegrity = {
  /** Result of PRAGMA integrity_check ("ok" when sound). */
  readonly sqlite: string;
  readonly foreignKeyViolations: bigint;
  readonly commitCount: bigint;
  readonly maxCommitNo: bigint | null;
  readonly deltaCount: bigint;
  readonly maxDeltaSeq: bigint | null;
  /** Delta rows that do not belong to a stored commit at or below the head. */
  readonly orphanDeltas: bigint;
  /**
   * commit_log rows whose redundant columns (kind, tick_before, tick_after) disagree with
   * the commit record they sit next to, or whose record does not parse as JSON.
   */
  readonly commitColumnMismatches: bigint;
  /**
   * delta rows whose redundant columns (tick, digest) disagree with the delta record or
   * with the digest list of their commit record, plus commits whose digest list does not
   * have exactly one stored delta row per entry.
   */
  readonly deltaColumnMismatches: bigint;
};

// ---------------------------------------------------------------------------
// Column and C1 helpers
// ---------------------------------------------------------------------------

function colText(row: SqlRow, name: string): string {
  const v = row[name];
  if (typeof v !== 'string') throw new CorruptHistoryError(`stored column ${name} is not TEXT`);
  return v;
}

function colInt(row: SqlRow, name: string): bigint {
  const v = row[name];
  if (typeof v !== 'bigint') throw new CorruptHistoryError(`stored column ${name} is not INTEGER`);
  return v;
}

function colIntOrNull(row: SqlRow, name: string): bigint | null {
  const v = row[name];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'bigint') throw new CorruptHistoryError(`stored column ${name} is not INTEGER`);
  return v;
}

/** Parse stored C1 text; anything that is not strict, canonical C1 is corruption. */
function parseStored(text: string, what: string, where: { commitNo?: string; table?: TableName; key?: Key } = {}): CValue {
  let value: CValue;
  try {
    value = parseStrict(text);
    if (canonicalize(value) !== text) throw new CanonError('SYNTAX', 'not in canonical form');
  } catch (e) {
    if (e instanceof CanonError) throw new CorruptHistoryError(`stored ${what} is not canonical C1 (${e.message})`, where);
    throw e;
  }
  return value;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asKey(value: CValue, table: TableName): Key {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0 && value.every((p) => typeof p === 'string')) {
    return value;
  }
  throw new CorruptHistoryError(`stored key of table ${table} is neither a string nor an array of strings`, { table });
}

function asRowValue(value: CValue, table: TableName, key: Key): Row {
  if (!isRecord(value)) throw new CorruptHistoryError(`stored row of table ${table} is not an object`, { table, key });
  return value;
}

/**
 * rowHash(table, key, row) = H("row", table, key, row) (profile §5) computed from the stored
 * canonical texts: with k = C1(key) and v = C1(row) the hashed string is
 * `["row",C1(table),k,v]`. Stored texts are canonical, so no parse is needed.
 */
export function storedRowHash(table: TableName, keyC1: string, rowC1: string): string {
  return sha256Hex(`["row",${quoteString(table)},${keyC1},${rowC1}]`);
}

/**
 * Net effect of a commit's deltas on the state domain, in the change-item form of
 * profile §8.0: the beforeHash of the first change of each row, the after-row of its
 * last change, rows whose final after-row hashes to their first beforeHash dropped,
 * ordered by (table, C1(key)) bytes. The chain inside the commit (each later
 * beforeHash equal to the rowHash of the earlier after-row) is replay's to check.
 * Throws CorruptHistoryError when a change item is malformed.
 */
export function netStateChanges(deltas: readonly DeltaRecord[], commitNo: string | null = null): RowChange[] {
  try {
    const first = new Map<string, { table: TableName; keyC1: string; key: Key; beforeHash: string | null; after: Row | null }>();
    for (const delta of deltas) {
      for (const change of delta.changes) {
        if (!isTableName(change.table)) throw new CanonError('SYNTAX', 'change item names an unknown table');
        const keyC1 = canonicalize(change.key);
        const id = `${change.table} ${keyC1}`;
        const seen = first.get(id);
        if (seen === undefined) {
          first.set(id, { table: change.table, keyC1, key: change.key, beforeHash: change.beforeHash, after: change.after });
        } else {
          seen.after = change.after;
        }
      }
    }
    const unchanged = (c: { table: TableName; keyC1: string; beforeHash: string | null; after: Row | null }): boolean =>
      c.after === null ? c.beforeHash === null : c.beforeHash === storedRowHash(c.table, c.keyC1, canonicalize(c.after));
    return [...first.values()]
      .filter((c) => !unchanged(c))
      .sort((a, b) => compareUtf8(a.table, b.table) || compareUtf8(a.keyC1, b.keyC1))
      .map((c) => ({ table: c.table, key: c.key, beforeHash: c.beforeHash, after: c.after }));
  } catch (e) {
    if (e instanceof CanonError || e instanceof TypeError) {
      throw new CorruptHistoryError(`${commitNo === null ? 'a commit' : `commit ${commitNo}`}: malformed change item in its deltas (${e.message})`, {
        commitNo,
      });
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// ReadView: every read, bound to one connection
// ---------------------------------------------------------------------------

// Redundant columns (kept for indexing and inspection) must repeat the hashed records exactly.
// JSON strings come back from json_extract as TEXT, so a JSON number or a missing field never
// equals the column's decimal text. A record that is not JSON at all counts as a mismatch.
const COMMIT_COLUMN_MISMATCHES = `
SELECT count(*) AS n FROM commit_log
WHERE CASE WHEN json_valid(record) THEN
        json_extract(record, '$.commitNo') IS NOT CAST(commit_no AS TEXT)
     OR json_extract(record, '$.kind') IS NOT kind
     OR json_extract(record, '$.tickBefore') IS NOT CAST(tick_before AS TEXT)
     OR json_extract(record, '$.tickAfter') IS NOT CAST(tick_after AS TEXT)
   ELSE 1 END`;
// a delta's digest column must be the entry of its commit record's digest list at the delta's position
const DELTA_COLUMN_MISMATCHES = `
SELECT count(*) AS n FROM delta d JOIN commit_log c ON c.commit_no = d.commit_no
WHERE CASE WHEN json_valid(d.record) AND json_valid(c.record) THEN
        json_extract(d.record, '$.deltaSeq') IS NOT CAST(d.delta_seq AS TEXT)
     OR json_extract(d.record, '$.tick') IS NOT CAST(d.tick AS TEXT)
     OR json_extract(c.record, '$.deltas[' || (SELECT count(*) FROM delta e WHERE e.commit_no = d.commit_no AND e.delta_seq < d.delta_seq) || ']') IS NOT d.digest
   ELSE 1 END`;
const DELTA_COUNT_MISMATCHES = `
SELECT count(*) AS n FROM commit_log c
WHERE json_valid(c.record)
  AND json_array_length(c.record, '$.deltas') IS NOT (SELECT count(*) FROM delta d WHERE d.commit_no = c.commit_no)`;

/** At most this many commits are fetched by one query when walking the history... */
const COMMIT_PAGE = 256n;
/** ...and about this many bytes of stored records (a single larger commit is still fetched alone). */
const COMMIT_PAGE_BYTES = 4 * 1024 * 1024;

/**
 * Read access to a world through one connection. All methods are synchronous.
 * Inside `withReadSnapshot` every call sees the same committed boundary.
 * A ReadView is also a core `RowReader`, so `publicReceiptOf(view, principal, key)` works
 * without loading the world into memory.
 */
export class ReadView implements RowReader {
  readonly #conn: SqlConnection;
  readonly #stmts = new Map<string, SqlStatement>();

  constructor(conn: SqlConnection) {
    this.#conn = conn;
  }

  /** @internal Prepared statement, cached per connection. */
  stmt(sql: string): SqlStatement {
    let s = this.#stmts.get(sql);
    if (s === undefined) {
      s = this.#conn.prepare(sql);
      this.#stmts.set(sql, s);
    }
    return s;
  }

  readHead(): Head {
    const row = this.stmt('SELECT * FROM head WHERE id = 1').get();
    if (row === undefined) throw new CorruptHistoryError('the store has no head row');
    return {
      commitNo: colInt(row, 'commit_no').toString(),
      tick: colInt(row, 'tick').toString(),
      lastAccept: colInt(row, 'last_accept').toString(),
      lastDelta: colInt(row, 'last_delta').toString(),
      enqueueSeq: colInt(row, 'enqueue_seq').toString(),
      rules: colText(row, 'rules'),
      stateRoot: colText(row, 'state_root'),
      controlRoot: colText(row, 'control_root'),
      logHead: colText(row, 'log_head'),
    };
  }

  readMeta(key: string): string | undefined {
    const row = this.stmt('SELECT v FROM meta WHERE k = ?').get(key);
    return row === undefined ? undefined : colText(row, 'v');
  }

  readManifest(): WorldManifest {
    const text = this.readMeta(META_MANIFEST);
    if (text === undefined) throw new CorruptHistoryError('the store has no world manifest');
    try {
      return parseManifest(text);
    } catch (e) {
      // a world made under another profile (e.g. v1) is not corrupt: this build cannot interpret it
      if (e instanceof StoreError && e.code === 'UNSUPPORTED_WORLD') throw e;
      throw new CorruptHistoryError(`stored world manifest is invalid (${messageOf(e)})`);
    }
  }

  /** One row by key (core RowReader). */
  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined {
    const domain = domainOf(table);
    const row = this.stmt('SELECT v FROM "row" WHERE domain = ? AND tbl = ? AND k = ?').get(domain, table, canonicalize(key));
    if (row === undefined) return undefined;
    return asRowValue(parseStored(colText(row, 'v'), 'row', { table, key }), table, key) as TableRows[T];
  }

  /**
   * Rows of a table whose key is an array starting with `first`
   * (e.g. inbox rows of one principal, balance rows of one actor), in C1(key) byte order.
   */
  rowsWithKeyPrefix<T extends TableName>(table: T, first: string): KeyedRow<T>[] {
    const domain = domainOf(table);
    // C1 of [first, …] starts with `["first",`; the next possible prefix replaces the comma (0x2c) with 0x2d
    const quoted = quoteString(first);
    const rows = this.stmt('SELECT k, v FROM "row" WHERE domain = ? AND tbl = ? AND k >= ? AND k < ? ORDER BY k').all(
      domain,
      table,
      `[${quoted},`,
      `[${quoted}-`,
    );
    return rows.map((r) => {
      const key = asKey(parseStored(colText(r, 'k'), 'key', { table }), table);
      return { key, row: asRowValue(parseStored(colText(r, 'v'), 'row', { table, key }), table, key) as TableRows[T] };
    });
  }

  /** Every row of one table, in C1(key) byte order. */
  rows<T extends TableName>(table: T): KeyedRow<T>[] {
    const domain = domainOf(table);
    return this.stmt('SELECT k, v FROM "row" WHERE domain = ? AND tbl = ? ORDER BY k')
      .all(domain, table)
      .map((r) => {
        const key = asKey(parseStored(colText(r, 'k'), 'key', { table }), table);
        return { key, row: asRowValue(parseStored(colText(r, 'v'), 'row', { table, key }), table, key) as TableRows[T] };
      });
  }

  /** Number of the last commit in the log, or null for an empty log. */
  lastCommitNo(): bigint | null {
    const row = this.stmt('SELECT max(commit_no) AS m FROM commit_log').get();
    return row === undefined ? null : colIntOrNull(row, 'm');
  }

  /** Row counts of the physical tables (cheap; no integrity check). */
  counts(): { readonly rows: bigint; readonly commits: bigint; readonly deltas: bigint; readonly opsTicks: bigint } {
    const n = (sql: string): bigint => {
      const row = this.stmt(sql).get();
      return row === undefined ? 0n : colInt(row, 'n');
    };
    return {
      rows: n('SELECT count(*) AS n FROM "row"'),
      commits: n('SELECT count(*) AS n FROM commit_log'),
      deltas: n('SELECT count(*) AS n FROM delta'),
      opsTicks: n('SELECT count(*) AS n FROM ops_tick'),
    };
  }

  /**
   * UTF-8 bytes of the stored canonical text: keys + rows per logical table,
   * commit records and delta records. This is the payload the hash domain and
   * the history are made of, without page overhead.
   */
  logicalBytes(): { readonly tables: { [table: string]: bigint }; readonly commitLog: bigint; readonly delta: bigint } {
    const tables: { [table: string]: bigint } = {};
    for (const r of this.stmt(
      'SELECT tbl, sum(length(CAST(k AS BLOB)) + length(CAST(v AS BLOB))) AS bytes FROM "row" GROUP BY tbl ORDER BY tbl',
    ).all()) {
      tables[colText(r, 'tbl')] = colIntOrNull(r, 'bytes') ?? 0n;
    }
    const one = (sql: string): bigint => {
      const row = this.stmt(sql).get();
      return row === undefined ? 0n : (colIntOrNull(row, 'bytes') ?? 0n);
    };
    return {
      tables,
      commitLog: one('SELECT sum(length(CAST(record AS BLOB))) AS bytes FROM commit_log'),
      delta: one('SELECT sum(length(CAST(record AS BLOB))) AS bytes FROM delta'),
    };
  }

  /**
   * Bytes of database pages per table and index (SQLite `dbstat`), or null when
   * the library was built without it. Operational figure; includes free space inside pages.
   */
  storageBytes(): { [name: string]: bigint } | null {
    try {
      const out: { [name: string]: bigint } = {};
      for (const r of this.stmt('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name').all()) {
        out[colText(r, 'name')] = colInt(r, 'bytes');
      }
      return out;
    } catch {
      return null;
    }
  }

  /** Every stored row as canonical text, ordered by (domain, table, C1(key) bytes). */
  *iterateRows(): IterableIterator<StoredRow> {
    for (const r of this.stmt('SELECT domain, tbl, k, v FROM "row" ORDER BY domain, tbl, k').iterate()) {
      const table = colText(r, 'tbl');
      const domain = colText(r, 'domain');
      if (!isTableName(table) || domainOf(table) !== domain) {
        throw new CorruptHistoryError(`stored row belongs to unknown table ${domain}/${table}`);
      }
      yield { domain: domainOf(table), table, keyC1: colText(r, 'k'), rowC1: colText(r, 'v') };
    }
  }

  /** Full row dump at the current head, without building the hash tree. */
  dump(): WorldDump {
    const part = (domain: Domain): { [table: string]: (readonly [Key, Row])[] } => {
      const out: { [table: string]: (readonly [Key, Row])[] } = {};
      for (const table of DOMAIN_TABLES[domain]) out[table] = [];
      return out;
    };
    const head = this.readHead();
    const state = part('state');
    const control = part('control');
    for (const r of this.iterateRows()) {
      const key = asKey(parseStored(r.keyC1, 'key', { table: r.table }), r.table);
      const row = asRowValue(parseStored(r.rowC1, 'row', { table: r.table, key }), r.table, key);
      (r.domain === 'state' ? state : control)[r.table]?.push([key, row]);
    }
    return { head, state, control };
  }

  /**
   * Load every row into a WorldState positioned at the stored head, recompute
   * both roots from the rows alone and compare everything with the head.
   * Any mismatch is CORRUPT_HISTORY; nothing is repaired.
   */
  loadState(): WorldState {
    const head = this.readHead();
    const rows: { table: TableName; key: Key; row: Row }[] = [];
    for (const r of this.iterateRows()) {
      const key = asKey(parseStored(r.keyC1, 'key', { table: r.table }), r.table);
      rows.push({ table: r.table, key, row: asRowValue(parseStored(r.rowC1, 'row', { table: r.table, key }), r.table, key) });
    }
    const corrupt = (msg: string): never => {
      throw new CorruptHistoryError(`commit ${head.commitNo}: ${msg}`, { commitNo: head.commitNo });
    };
    let state: WorldState;
    let derived: Head;
    try {
      state = WorldState.fromRows(rows, { commitNo: BigInt(head.commitNo), logHead: head.logHead });
      derived = state.head();
    } catch (e) {
      if (e instanceof InvariantError || e instanceof CanonError) return corrupt(`stored rows are malformed (${e.message})`);
      throw e;
    }
    const recomputed = state.recomputeRoots();
    if (recomputed.stateRoot !== head.stateRoot || state.stateRoot !== head.stateRoot) {
      return corrupt('stateRoot of the stored rows does not match the head');
    }
    if (recomputed.controlRoot !== head.controlRoot || state.controlRoot !== head.controlRoot) {
      return corrupt('controlRoot of the stored rows does not match the head');
    }
    for (const f of ['tick', 'lastAccept', 'lastDelta', 'enqueueSeq', 'rules'] as const) {
      if (derived[f] !== head[f]) return corrupt(`head.${f} does not match the stored rows`);
    }
    const lastNo = this.lastCommitNo();
    if (lastNo === null || lastNo.toString() !== head.commitNo) return corrupt('the last commit_log row does not match the head');
    // the last commit as stored (its redundant columns and its delta rows checked by readCommits) is the head
    const last = this.readCommit(lastNo);
    if (
      last === undefined ||
      last.hash !== head.logHead ||
      last.record.stateRoot !== head.stateRoot ||
      last.record.controlRoot !== head.controlRoot ||
      last.record.tickAfter !== head.tick ||
      last.record.rules !== head.rules
    ) {
      return corrupt('the last commit_log row does not match the head');
    }
    const maxDelta = this.stmt('SELECT max(delta_seq) AS m FROM delta').get();
    const lastDelta = maxDelta === undefined ? null : colIntOrNull(maxDelta, 'm');
    if ((lastDelta ?? 0n).toString() !== head.lastDelta) return corrupt('the last delta row does not match head.lastDelta');
    return state;
  }

  /**
   * Stored commits with commitNo in [from, to], ascending. Each bundle carries
   * the hashed material (`record`, `hash`, `prevHash`, `deltas`) exactly as
   * stored. `controlChanges` is `record.control` and `stateChanges` is the net
   * effect of the deltas; for the genesis commit both are empty, because
   * genesis rows are regenerated from the manifest, not stored in the log.
   */
  readCommits(from: bigint, to: bigint): CommitBundle[] {
    if (to < from) return [];
    const commits = this.stmt(
      'SELECT commit_no, kind, tick_before, tick_after, hash, prev_hash, record FROM commit_log WHERE commit_no BETWEEN ? AND ? ORDER BY commit_no',
    ).all(from, to);
    const deltaRows = this.stmt(
      'SELECT delta_seq, commit_no, tick, digest, record FROM delta WHERE commit_no BETWEEN ? AND ? ORDER BY delta_seq',
    ).all(from, to);
    const deltasByCommit = new Map<bigint, { readonly records: DeltaRecord[]; readonly digests: string[] }>();
    for (const d of deltaRows) {
      const commitNo = colInt(d, 'commit_no');
      const where = { commitNo: commitNo.toString() };
      const record = parseStored(colText(d, 'record'), 'delta record', where);
      // delta_seq and tick repeat fields of the record; digest repeats the commit record's entry (checked below)
      if (!isRecord(record) || record['deltaSeq'] !== colInt(d, 'delta_seq').toString() || record['tick'] !== colInt(d, 'tick').toString()) {
        throw new CorruptHistoryError(`commit ${where.commitNo}: delta row ${colInt(d, 'delta_seq').toString()} does not match its record`, where);
      }
      const entry = deltasByCommit.get(commitNo) ?? { records: [], digests: [] };
      entry.records.push(record as unknown as DeltaRecord);
      entry.digests.push(colText(d, 'digest'));
      deltasByCommit.set(commitNo, entry);
    }
    return commits.map((c) => {
      const commitNo = colInt(c, 'commit_no');
      const where = { commitNo: commitNo.toString() };
      const record = parseStored(colText(c, 'record'), 'commit record', where);
      // kind, tick_before and tick_after repeat fields of the record
      if (
        !isRecord(record) ||
        record['commitNo'] !== where.commitNo ||
        record['kind'] !== colText(c, 'kind') ||
        record['tickBefore'] !== colInt(c, 'tick_before').toString() ||
        record['tickAfter'] !== colInt(c, 'tick_after').toString()
      ) {
        throw new CorruptHistoryError(`commit ${where.commitNo}: commit_log row does not match its record`, where);
      }
      const typed = record as unknown as CommitRecord;
      const stored = deltasByCommit.get(commitNo) ?? { records: [], digests: [] };
      const recorded: unknown = record['deltas'];
      if (!Array.isArray(recorded) || canonicalize(recorded) !== canonicalize(stored.digests)) {
        throw new CorruptHistoryError(`commit ${where.commitNo}: the stored delta rows do not match the digest list of the commit record`, where);
      }
      const deltas = stored.records;
      const genesis = typed.kind === 'genesis';
      return {
        record: typed,
        hash: colText(c, 'hash'),
        prevHash: colText(c, 'prev_hash'),
        deltas,
        stateChanges: genesis ? [] : netStateChanges(deltas, where.commitNo),
        controlChanges: genesis || !Array.isArray(typed.control) ? [] : typed.control,
      };
    });
  }

  readCommit(commitNo: bigint): CommitBundle | undefined {
    return this.readCommits(commitNo, commitNo)[0];
  }

  /**
   * @internal Last commit of the page that starts at `from` (and ends at `to` at the latest):
   * at most COMMIT_PAGE commits and about COMMIT_PAGE_BYTES of stored records, but always at
   * least the commit `from` itself. Only sizes are read here, never the records.
   */
  pageEnd(from: bigint, to: bigint): bigint {
    let end = from;
    let bytes = 0;
    let first = true;
    for (const r of this.stmt(
      `SELECT c.commit_no AS n,
              octet_length(c.record) + coalesce((SELECT sum(octet_length(d.record)) FROM delta d WHERE d.commit_no = c.commit_no), 0) AS b
       FROM commit_log c WHERE c.commit_no BETWEEN ? AND ? ORDER BY c.commit_no LIMIT ?`,
    ).iterate(from, to, COMMIT_PAGE)) {
      const size = Number(colIntOrNull(r, 'b') ?? 0n);
      if (!first && bytes + size > COMMIT_PAGE_BYTES) break;
      first = false;
      bytes += size;
      end = colInt(r, 'n');
    }
    return end;
  }

  /**
   * Like readCommits, but fetched page by page (bounded by count and by size) so that a long
   * history, or one of very large commits, is never held in memory at once.
   */
  *iterateCommits(from: bigint, to: bigint): IterableIterator<CommitBundle> {
    for (let start = from; start <= to; ) {
      const end = this.pageEnd(start, to);
      const page = this.readCommits(start, end);
      if (page.length === 0) return; // nothing stored from here on
      yield* page;
      start = end + 1n;
    }
  }

  /** ops_tick rows with tick in [fromTick, toTick], ascending. */
  readOpsTicks(fromTick = 0n, toTick: bigint = 9223372036854775807n): OpsTick[] {
    return this.stmt('SELECT * FROM ops_tick WHERE tick BETWEEN ? AND ? ORDER BY tick')
      .all(fromTick, toTick)
      .map((r) => ({
        tick: colInt(r, 'tick'),
        wallMs: colIntOrNull(r, 'wall_ms') ?? 0n,
        durationUs: colIntOrNull(r, 'duration_us') ?? 0n,
        executed: colIntOrNull(r, 'executed') ?? 0n,
        deferred: colIntOrNull(r, 'deferred') ?? 0n,
        queueLen: colIntOrNull(r, 'queue_len') ?? 0n,
        lagMs: colIntOrNull(r, 'lag_ms'),
      }));
  }

  /** Physical and referential checks used by crash tests and by restore procedures. */
  integrity(): StoreIntegrity {
    const one = (sql: string, column: string): bigint | null => {
      const row = this.stmt(sql).get();
      return row === undefined ? null : colIntOrNull(row, column);
    };
    const check = this.stmt('PRAGMA integrity_check').all();
    const sqlite = check.map((r) => String(Object.values(r)[0])).join('; ');
    const head = this.readHead();
    const orphan = this.stmt(
      'SELECT count(*) AS n FROM delta WHERE commit_no > ? OR delta_seq > ? OR commit_no NOT IN (SELECT commit_no FROM commit_log)',
    ).get(BigInt(head.commitNo), BigInt(head.lastDelta));
    return {
      sqlite,
      foreignKeyViolations: BigInt(this.stmt('PRAGMA foreign_key_check').all().length),
      commitCount: one('SELECT count(*) AS n FROM commit_log', 'n') ?? 0n,
      maxCommitNo: one('SELECT max(commit_no) AS m FROM commit_log', 'm'),
      deltaCount: one('SELECT count(*) AS n FROM delta', 'n') ?? 0n,
      maxDeltaSeq: one('SELECT max(delta_seq) AS m FROM delta', 'm'),
      orphanDeltas: orphan === undefined ? 0n : colInt(orphan, 'n'),
      commitColumnMismatches: one(COMMIT_COLUMN_MISMATCHES, 'n') ?? 0n,
      deltaColumnMismatches: (one(DELTA_COLUMN_MISMATCHES, 'n') ?? 0n) + (one(DELTA_COUNT_MISMATCHES, 'n') ?? 0n),
    };
  }
}

// ---------------------------------------------------------------------------
// Writing one commit (shared by createWorld and WorldWriter.commit)
// ---------------------------------------------------------------------------

/**
 * Apply one change item (profile §8.0) to the stored rows. The before-image is checked by
 * hash: `beforeHash: null` requires the row to be absent; otherwise the rowHash of the
 * stored row must equal `beforeHash`. Any other state of the stored row is CORRUPT_HISTORY
 * (nothing is repaired; the caller rolls the transaction back).
 */
function writeRowChange(view: ReadView, driver: SqlDriver, change: RowChange, commitNo: string): void {
  const domain = domainOf(change.table);
  const k = canonicalize(change.key);
  const where = { commitNo, table: change.table, key: change.key };
  const diverged = (): never => {
    throw new CorruptHistoryError(
      `commit ${commitNo}: stored row ${change.table} ${k} does not match the beforeHash of the commit`,
      where,
    );
  };
  const after = change.after === null ? null : canonicalize(change.after);
  if (change.beforeHash === null) {
    if (after === null) {
      // nothing before, nothing after: the row must simply be absent
      if (view.stmt('SELECT 1 AS x FROM "row" WHERE domain = ? AND tbl = ? AND k = ?').get(domain, change.table, k) !== undefined) diverged();
      return;
    }
    try {
      view.stmt('INSERT INTO "row"(domain, tbl, k, v) VALUES (?, ?, ?, ?)').run(domain, change.table, k, after);
    } catch (e) {
      if (isConstraint(driver, e)) diverged();
      throw e;
    }
    return;
  }
  const stored = view.stmt('SELECT v FROM "row" WHERE domain = ? AND tbl = ? AND k = ?').get(domain, change.table, k);
  if (stored === undefined) return diverged();
  const v = colText(stored, 'v');
  if (storedRowHash(change.table, k, v) !== change.beforeHash) diverged();
  // `AND v = ?` keeps the write tied to the row whose hash was just checked
  const r =
    after === null
      ? view.stmt('DELETE FROM "row" WHERE domain = ? AND tbl = ? AND k = ? AND v = ?').run(domain, change.table, k, v)
      : view.stmt('UPDATE "row" SET v = ? WHERE domain = ? AND tbl = ? AND k = ? AND v = ?').run(after, domain, change.table, k, v);
  if (r.changes !== 1n) diverged();
}

/** Internal consistency of a bundle: hash chain position and delta digests. Returns the commit number. */
function checkBundle(bundle: CommitBundle): bigint {
  const record = bundle.record;
  if (commitHashOf(bundle.prevHash, record) !== bundle.hash) {
    throw new InvariantError(`commit ${record.commitNo}: bundle hash does not match its record`);
  }
  if (record.deltas.length !== bundle.deltas.length) {
    throw new InvariantError(`commit ${record.commitNo}: delta count does not match the record`);
  }
  bundle.deltas.forEach((delta, i) => {
    if (deltaDigestOf(delta) !== record.deltas[i]) {
      throw new InvariantError(`commit ${record.commitNo}: delta ${delta.deltaSeq} does not match its digest`);
    }
  });
  return BigInt(record.commitNo);
}

/**
 * The body of one commit transaction, in the order fixed by architecture §4.1:
 * rows → deltas → commit_log → head. The caller owns BEGIN and COMMIT.
 * The head is derived from the rows as stored (clock, counters, rules), so a
 * head can never describe rows that are not in the same transaction.
 */
function writeCommitBody(
  driver: SqlDriver,
  view: ReadView,
  bundle: CommitBundle,
  commitNo: bigint,
  fault: FaultHook | null,
): void {
  const record = bundle.record;
  const no = commitNo.toString();

  for (const change of bundle.stateChanges) writeRowChange(view, driver, change, no);
  for (const change of bundle.controlChanges) writeRowChange(view, driver, change, no);
  fault?.('after-rows', commitNo);

  const insertDelta = view.stmt('INSERT INTO delta(delta_seq, commit_no, tick, digest, record) VALUES (?, ?, ?, ?, ?)');
  bundle.deltas.forEach((delta, i) => {
    insertDelta.run(BigInt(delta.deltaSeq), commitNo, BigInt(delta.tick), record.deltas[i] ?? '', canonicalize(delta));
  });
  fault?.('after-deltas', commitNo);

  view
    .stmt(
      'INSERT INTO commit_log(commit_no, kind, tick_before, tick_after, hash, prev_hash, record) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(commitNo, record.kind, BigInt(record.tickBefore), BigInt(record.tickAfter), bundle.hash, bundle.prevHash, canonicalize(record));
  fault?.('after-commit-log', commitNo);

  const clock = view.get('clock', 'clock');
  const counters = view.get('counters', 'counters');
  const rules = view.get('rules', 'rules');
  if (clock === undefined || counters === undefined || rules === undefined) {
    throw new CorruptHistoryError(`commit ${no}: the stored rows have no clock/counters/rules row`, { commitNo: no });
  }
  if (clock.tick !== record.tickAfter || rules.rules !== record.rules) {
    throw new CorruptHistoryError(`commit ${no}: the stored clock or rules row does not match the commit record`, {
      commitNo: no,
    });
  }
  view
    .stmt(
      `INSERT INTO head(id, commit_no, tick, last_accept, last_delta, enqueue_seq, rules, state_root, control_root, log_head)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET commit_no = excluded.commit_no, tick = excluded.tick,
         last_accept = excluded.last_accept, last_delta = excluded.last_delta, enqueue_seq = excluded.enqueue_seq,
         rules = excluded.rules, state_root = excluded.state_root, control_root = excluded.control_root,
         log_head = excluded.log_head`,
    )
    .run(
      commitNo,
      BigInt(clock.tick),
      BigInt(counters.acceptSeq),
      BigInt(counters.deltaSeq),
      BigInt(counters.enqueueSeq),
      rules.rules,
      record.stateRoot,
      record.controlRoot,
      bundle.hash,
    );
  fault?.('after-head', commitNo);
}

function rollbackQuietly(conn: SqlConnection): void {
  try {
    if (conn.inTransaction) conn.rollback();
  } catch {
    // the original failure is the one worth reporting; recover() retries the rollback
  }
}

// ---------------------------------------------------------------------------
// Reader and writer
// ---------------------------------------------------------------------------

function resolveFault(options: StoreOptions): FaultHook | null {
  if (options.fault === null) return null;
  return options.fault ?? faultHookFromEnv() ?? null;
}

function openConnection(path: string, driver: SqlDriver, readOnly: boolean): { conn: SqlConnection; sqliteVersion: string } {
  if (!existsSync(path)) throw new StoreError('NO_WORLD', `no world database at ${path}`);
  const conn = driver.open(path, { readOnly, mustExist: true, busyTimeoutMs: 5000 });
  try {
    const sqliteVersion = assertSqliteVersion(conn);
    if (readOnly) configureReader(conn);
    else configureWriter(conn);
    let schema: string | undefined;
    try {
      const row = conn.prepare('SELECT v FROM meta WHERE k = ?').get(META_SCHEMA);
      schema = row === undefined ? undefined : colText(row, 'v');
    } catch (e) {
      throw new StoreError('UNSUPPORTED_STORE', `${path} is not a world database (${messageOf(e)})`, e);
    }
    if (schema !== STORE_SCHEMA) {
      throw new StoreError('UNSUPPORTED_STORE', `${path} has store schema ${schema ?? '(none)'}, expected ${STORE_SCHEMA}`);
    }
    return { conn, sqliteVersion };
  } catch (e) {
    conn.close();
    throw e;
  }
}

/** A read-only connection to a world. Never takes the writer lock; never blocks the writer (WAL). */
export class WorldReader {
  readonly dir: string;
  readonly driver: SqlDriver;
  readonly sqliteVersion: string;
  protected readonly conn: SqlConnection;
  protected readonly view: ReadView;
  #closed = false;

  /** @internal use openReader / openWriter */
  constructor(dir: string, driver: SqlDriver, conn: SqlConnection, sqliteVersion: string) {
    this.dir = dir;
    this.driver = driver;
    this.conn = conn;
    this.sqliteVersion = sqliteVersion;
    this.view = new ReadView(conn);
  }

  get isOpen(): boolean {
    return !this.#closed;
  }

  protected assertOpen(): void {
    if (this.#closed) throw new StoreError('CLOSED', 'the store connection is closed');
  }

  /**
   * Run `fn` inside one read transaction: every read made through the view sees
   * the same committed boundary, whatever the writer commits meanwhile.
   * `fn` must be synchronous and must finish any row iteration before returning.
   * Keep it short: an open read transaction holds back WAL checkpoints.
   */
  withReadSnapshot<T>(fn: (view: ReadView) => T): T {
    this.assertOpen();
    if (this.conn.inTransaction) return fn(this.view);
    this.conn.begin('deferred');
    try {
      const result = fn(this.view);
      this.conn.commit();
      return result;
    } catch (e) {
      rollbackQuietly(this.conn);
      throw e;
    }
  }

  readHead(): Head {
    return this.withReadSnapshot((v) => v.readHead());
  }

  readManifest(): WorldManifest {
    return this.withReadSnapshot((v) => v.readManifest());
  }

  readMeta(key: string): string | undefined {
    return this.withReadSnapshot((v) => v.readMeta(key));
  }

  /** See ReadView.loadState: all rows, roots recomputed and compared with the head (CORRUPT_HISTORY on mismatch). */
  loadState(): WorldState {
    return this.withReadSnapshot((v) => v.loadState());
  }

  dump(): WorldDump {
    return this.withReadSnapshot((v) => v.dump());
  }

  readCommits(from: bigint, to: bigint): CommitBundle[] {
    return this.withReadSnapshot((v) => v.readCommits(from, to));
  }

  readOpsTicks(fromTick?: bigint, toTick?: bigint): OpsTick[] {
    return this.withReadSnapshot((v) => v.readOpsTicks(fromTick, toTick));
  }

  integrity(): StoreIntegrity {
    return this.withReadSnapshot((v) => v.integrity());
  }

  /** Consistent copy of the whole database into a new file through the SQLite online backup API. */
  async backup(destinationPath: string): Promise<void> {
    this.assertOpen();
    if (existsSync(destinationPath)) throw new StoreError('WORLD_EXISTS', `refusing to overwrite ${destinationPath}`);
    await this.conn.backup(destinationPath);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.conn.close();
  }
}

/**
 * The single writer of a world. Holds the writer lock from openWriter until
 * close (or process death).
 */
export class WorldWriter extends WorldReader {
  readonly #lock: WriterLock;
  readonly #fault: FaultHook | null;
  readonly #pendingOps: OpsTick[] = [];

  /** @internal use openWriter */
  constructor(dir: string, driver: SqlDriver, conn: SqlConnection, sqliteVersion: string, lock: WriterLock, fault: FaultHook | null) {
    super(dir, driver, conn, sqliteVersion);
    this.#lock = lock;
    this.#fault = fault;
  }

  /**
   * Persist one commit in ONE transaction:
   * BEGIN IMMEDIATE → row inserts/updates/deletes from stateChanges and
   * controlChanges → delta rows → commit_log row → head → COMMIT.
   * Returns only after COMMIT succeeded (synchronous=FULL).
   *
   * Throws
   *  - StoreError(STALE_HEAD) when the bundle does not follow the stored head (nothing written);
   *  - CorruptHistoryError when the rowHash of a stored row is not the bundle's beforeHash,
   *    or a row that must be absent exists (nothing written);
   *  - StoreError(COMMIT_FAILED) for any other failure. The transaction is rolled
   *    back when possible; whether the commit landed must then be decided by
   *    re-reading the head (`recover()`), never assumed.
   */
  commit(bundle: CommitBundle): void {
    this.assertOpen();
    const commitNo = checkBundle(bundle);
    const conn = this.conn;
    let flushed: number;
    try {
      conn.begin('immediate');
      const head = this.view.readHead();
      if (BigInt(head.commitNo) + 1n !== commitNo || head.logHead !== bundle.prevHash) {
        throw new StoreError(
          'STALE_HEAD',
          `commit ${commitNo.toString()} does not follow the stored head (commit ${head.commitNo})`,
        );
      }
      flushed = this.#writeOps();
      writeCommitBody(this.driver, this.view, bundle, commitNo, this.#fault);
      this.#fault?.('before-commit', commitNo);
      conn.commit();
    } catch (e) {
      rollbackQuietly(conn);
      if (e instanceof CorruptHistoryError || (e instanceof StoreError && e.code === 'STALE_HEAD')) throw e;
      throw new StoreError('COMMIT_FAILED', `commit ${commitNo.toString()} failed: ${messageOf(e)}`, e);
    }
    this.#pendingOps.splice(0, flushed);
    try {
      this.#fault?.('after-commit', commitNo);
    } catch (e) {
      throw new StoreError('COMMIT_FAILED', `commit ${commitNo.toString()} could not be confirmed: ${messageOf(e)}`, e);
    }
  }

  /**
   * Queue one ops_tick row. It is written inside the next commit transaction
   * (or by flushOps / close), so metrics cost no extra fsync and can include
   * the duration of the tick's own COMMIT. A crash loses at most the queued rows.
   */
  appendOpsTick(row: OpsTick): void {
    this.assertOpen();
    this.#pendingOps.push(row);
  }

  /** Write queued ops_tick rows now, in their own transaction. */
  flushOps(): void {
    this.assertOpen();
    if (this.#pendingOps.length === 0) return;
    const conn = this.conn;
    let flushed: number;
    try {
      conn.begin('immediate');
      flushed = this.#writeOps();
      conn.commit();
    } catch (e) {
      rollbackQuietly(conn);
      throw new StoreError('COMMIT_FAILED', `writing ops_tick failed: ${messageOf(e)}`, e);
    }
    this.#pendingOps.splice(0, flushed);
  }

  #writeOps(): number {
    if (this.#pendingOps.length === 0) return 0;
    const stmt = this.view.stmt(
      'INSERT OR REPLACE INTO ops_tick(tick, wall_ms, duration_us, executed, deferred, queue_len, lag_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const o of this.#pendingOps) stmt.run(o.tick, o.wallMs, o.durationUs, o.executed, o.deferred, o.queueLen, o.lagMs);
    return this.#pendingOps.length;
  }

  /**
   * After a failed or unconfirmed commit: make sure no transaction is left open
   * and return the head as stored. Throws if the database cannot be read.
   */
  recover(): Head {
    this.assertOpen();
    if (this.conn.inTransaction) this.conn.rollback();
    return this.readHead();
  }

  /**
   * Move committed WAL frames into the database file. PASSIVE never waits for
   * readers; it checkpoints what it can and says whether something was in the way.
   */
  checkpoint(): WalCheckpoint {
    this.assertOpen();
    const row = this.conn.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    const n = (name: string): bigint => {
      const v = row?.[name];
      return typeof v === 'bigint' ? v : -1n;
    };
    return { busy: n('busy') !== 0n, walFrames: n('log').toString(), checkpointedFrames: n('checkpointed').toString() };
  }

  get lockHeld(): boolean {
    return this.#lock.held;
  }

  /**
   * @internal Bulk loading of a staging database that is not a world yet (restore):
   * commits are no longer forced to disk one by one. `settle()` must follow before the
   * database is published; until then a crash may lose or tear the staging file, which
   * is discarded anyway.
   */
  relaxDurability(): void {
    this.assertOpen();
    this.conn.exec('PRAGMA synchronous = OFF');
  }

  /**
   * @internal End of a bulk load: back to synchronous=FULL, every WAL frame moved into
   * the database file and the WAL truncated, and the file forced to disk.
   */
  settle(): void {
    this.assertOpen();
    configureWriter(this.conn);
    const row = this.conn.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (row?.['busy'] !== 0n) throw new StoreError('COMMIT_FAILED', 'the staging database could not be checkpointed');
  }

  override close(): void {
    if (!this.isOpen) return;
    try {
      rollbackQuietly(this.conn);
      this.flushOps();
    } catch {
      // metrics are best effort; history is already durable
    }
    try {
      super.close();
    } finally {
      this.#lock.release();
    }
  }
}

/**
 * Open the world in `dir` for writing. Fails with WRITER_LOCKED while another
 * writer (in this or any other process) is alive, and with NO_WORLD when the
 * directory holds no world — a database is never created implicitly.
 */
export function openWriter(dir: string, options: StoreOptions = {}): WorldWriter {
  return openWriterFile(dir, DB_FILE, options);
}

/**
 * @internal Open the database file `dbFile` in `dir` for writing, under the writer lock of
 * `dir`. Only `world.db` is a world; restore builds its staging database under another
 * name so that an interrupted restore can never be opened as one.
 */
export function openWriterFile(dir: string, dbFile: string, options: StoreOptions = {}): WorldWriter {
  const driver = options.driver ?? betterSqlite3Driver;
  const fault = resolveFault(options);
  const abs = resolve(dir);
  const path = join(abs, dbFile);
  if (!existsSync(path)) throw new StoreError('NO_WORLD', `no world database in ${abs}`);
  const lock = WriterLock.acquire(abs, driver);
  try {
    const { conn, sqliteVersion } = openConnection(path, driver, false);
    return new WorldWriter(abs, driver, conn, sqliteVersion, lock, fault);
  } catch (e) {
    lock.release();
    throw e;
  }
}

/** Open a read-only connection to the world in `dir`. */
export function openReader(dir: string, options: Pick<StoreOptions, 'driver'> = {}): WorldReader {
  const driver = options.driver ?? betterSqlite3Driver;
  const abs = resolve(dir);
  const { conn, sqliteVersion } = openConnection(join(abs, DB_FILE), driver, true);
  return new WorldReader(abs, driver, conn, sqliteVersion);
}

// ---------------------------------------------------------------------------
// createWorld
// ---------------------------------------------------------------------------

function checkGenesis(manifest: WorldManifest, bundle: CommitBundle, state: WorldState): void {
  const bad = (msg: string): never => {
    throw new StoreError('INVALID_GENESIS', `createWorld: ${msg}`);
  };
  const record = bundle.record;
  if (record.kind !== 'genesis' || record.commitNo !== '0') return bad('the bundle is not a genesis commit');
  if (bundle.prevHash !== ZERO_HASH || commitHashOf(ZERO_HASH, record) !== bundle.hash) {
    return bad('the genesis hash does not match its record');
  }
  if (bundle.deltas.length !== 0) return bad('a genesis commit has no deltas');
  if (state.commitNo !== 0n || state.logHead !== bundle.hash) return bad('the state is not positioned at the genesis commit');
  if (state.stateRoot !== record.stateRoot || state.controlRoot !== record.controlRoot) {
    return bad('the state roots do not match the genesis record');
  }
  if (manifest.genesisHash !== bundle.hash) return bad('manifest.genesisHash is not the hash of the genesis commit');
  const input = record.input;
  if (
    input === null ||
    input['seed'] !== manifest.seed ||
    input['gen'] !== manifest.gen ||
    input['rules'] !== manifest.rules ||
    canonicalize(input['params']) !== canonicalize(manifest.params)
  ) {
    return bad('manifest seed/params/gen/rules do not match the genesis input');
  }
}

/** Unicode version of the running ICU/V8 (decides NFC), as recorded in meta['unicode'] at creation. */
export function runtimeUnicodeVersion(): string {
  return process.versions.unicode ?? 'unknown';
}

const INIT_SUFFIX = '.init';
const SIDE_FILES = ['', '-journal', '-wal', '-shm'];
/** Files SQLite would read together with `world.db` if it existed: a journal or WAL to replay, a WAL index. */
const DB_SIDE_FILES = ['-wal', '-shm', '-journal'];

/**
 * A database must never be created next to the journal, WAL or WAL index of one that is
 * gone: SQLite would take an old WAL as part of the new database and replay it onto it.
 */
function refuseStaleSideFiles(dbPath: string): void {
  const stale = DB_SIDE_FILES.map((s) => dbPath + s).filter((p) => existsSync(p));
  if (stale.length > 0 && !existsSync(dbPath)) {
    throw new StoreError(
      'STALE_SIDE_FILES',
      `${dbPath} is absent but ${stale.join(', ')} ${stale.length === 1 ? 'is' : 'are'} present; a new world must not inherit them (move them away after checking what they belong to)`,
    );
  }
}

/**
 * Create the world database in `dir` from a genesis produced by @mw/core.
 * Refuses a directory that already holds a world (WORLD_EXISTS), a directory
 * whose writer lock is held (WRITER_LOCKED), a path that is a file
 * (TARGET_NOT_DIRECTORY) and a directory in which world.db is missing but its
 * WAL, WAL index or journal is still there (STALE_SIDE_FILES).
 *
 * The database is built under a temporary name in one transaction, re-read
 * and checked against `state`, checkpointed, closed and only then renamed to
 * its final name, so an interrupted creation never leaves a half-made world.
 */
export function createWorld(
  dir: string,
  manifest: WorldManifest,
  genesisBundle: CommitBundle,
  state: WorldState,
  options: StoreOptions = {},
): void {
  createWorldFile(dir, DB_FILE, manifest, genesisBundle, state, options);
}

/** @internal createWorld for a database file named `dbFile` (restore staging). */
export function createWorldFile(
  dir: string,
  dbFile: string,
  manifest: WorldManifest,
  genesisBundle: CommitBundle,
  state: WorldState,
  options: StoreOptions = {},
): void {
  const driver = options.driver ?? betterSqlite3Driver;
  const fault = resolveFault(options);
  const checked = validateManifest(manifest);
  checkBundle(genesisBundle);
  checkGenesis(checked, genesisBundle, state);

  const abs = resolve(dir);
  const dbPath = join(abs, dbFile);
  ensureDirectory(abs);
  if (existsSync(dbPath)) throw new StoreError('WORLD_EXISTS', `${abs} already holds a world`);
  refuseStaleSideFiles(dbPath); // before the lock file is created: a refused directory is left exactly as it was
  const lock = WriterLock.acquire(abs, driver);
  try {
    if (existsSync(dbPath)) throw new StoreError('WORLD_EXISTS', `${abs} already holds a world`);
    refuseStaleSideFiles(dbPath);
    const initPath = dbPath + INIT_SUFFIX;
    const removeInit = (): void => {
      for (const s of SIDE_FILES) rmSync(initPath + s, { force: true });
    };
    removeInit(); // leftovers of an interrupted creation

    const conn = driver.open(initPath, { readOnly: false, mustExist: false, busyTimeoutMs: 0 });
    try {
      assertSqliteVersion(conn);
      configureWriter(conn);
      conn.begin('immediate');
      conn.exec(SCHEMA_SQL);
      const putMeta = conn.prepare('INSERT INTO meta(k, v) VALUES (?, ?)');
      putMeta.run(META_SCHEMA, STORE_SCHEMA);
      putMeta.run(META_MANIFEST, manifestText(checked));
      putMeta.run(META_UNICODE, runtimeUnicodeVersion());
      const view = new ReadView(conn);
      writeCommitBody(driver, view, genesisBundle, 0n, fault);
      const stored = view.loadState();
      if (stored.stateRoot !== state.stateRoot || stored.controlRoot !== state.controlRoot || stored.logHead !== state.logHead) {
        throw new StoreError('INVALID_GENESIS', 'createWorld: the stored rows do not reproduce the genesis state');
      }
      fault?.('before-commit', 0n);
      conn.commit();
      fault?.('after-commit', 0n);
      conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (e) {
      rollbackQuietly(conn);
      conn.close();
      removeInit();
      throw e;
    }
    conn.close(); // last connection: the WAL is checkpointed and removed
    const walPath = `${initPath}-wal`;
    if (existsSync(walPath)) {
      if (statSync(walPath).size !== 0) {
        throw new StoreError('COMMIT_FAILED', `createWorld: ${walPath} was not checkpointed; the world was not published`);
      }
      rmSync(walPath, { force: true });
    }
    rmSync(`${initPath}-shm`, { force: true });
    fsyncFile(initPath);
    renameSync(initPath, dbPath); // under the writer lock, after the existence check: nothing is overwritten
    fsyncDirectory(abs);
  } finally {
    lock.release();
  }
}
