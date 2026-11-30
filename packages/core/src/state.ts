import { H, canonicalize, compareUtf8, sha256Hex } from '@mw/canon';
import { InvariantError } from './errors.ts';
import { CONTROL_TABLES, STATE_TABLES } from './types.ts';
import type { Domain, Head, Key, Row, RowChange, TableName, TableRows } from './types.ts';

// ---------------------------------------------------------------------------
// Hash tree primitives (profile §5)
//
// The incremental path below builds the C1 text of each hash input by string
// concatenation of already-canonical fragments. `WorldState.recomputeRoots`
// recomputes everything through the generic `H` over plain values; tests assert
// that both paths agree.
// ---------------------------------------------------------------------------

const HEX_DIGITS = '0123456789abcdef';

/** "00" .. "ff" in ascending order. */
export const BUCKET_HEX: readonly string[] = (() => {
  const out: string[] = [];
  for (const hi of HEX_DIGITS) for (const lo of HEX_DIGITS) out.push(hi + lo);
  return out;
})();

const BUCKET_INDEX: ReadonlyMap<string, number> = new Map(BUCKET_HEX.map((h, i) => [h, i]));

export const DOMAIN_TABLES: { readonly [D in Domain]: readonly TableName[] } = {
  state: STATE_TABLES,
  control: CONTROL_TABLES,
};

const ALL_TABLES: readonly TableName[] = [...STATE_TABLES, ...CONTROL_TABLES];

const DOMAIN_OF: ReadonlyMap<TableName, Domain> = new Map<TableName, Domain>([
  ...STATE_TABLES.map((t): [TableName, Domain] => [t, 'state']),
  ...CONTROL_TABLES.map((t): [TableName, Domain] => [t, 'control']),
]);

export function domainOf(table: TableName): Domain {
  const d = DOMAIN_OF.get(table);
  if (d === undefined) throw new InvariantError(`unknown table ${table}`);
  return d;
}

export function isTableName(v: unknown): v is TableName {
  return typeof v === 'string' && DOMAIN_OF.has(v as TableName);
}

type Entry = {
  readonly key: Key;
  readonly keyC1: string;
  readonly row: Row;
  readonly rowC1: string;
  readonly rowHash: string;
};

type TableData = {
  readonly name: TableName;
  readonly nameC1: string;
  readonly buckets: ReadonlyMap<string, Entry>[];
  readonly bucketHashes: string[];
  hash: string;
  size: number;
};

function bucketIndexOf(nameC1: string, keyC1: string): number {
  const hex = sha256Hex(`["bucket",${nameC1},${keyC1}]`).slice(0, 2);
  const idx = BUCKET_INDEX.get(hex);
  if (idx === undefined) throw new InvariantError('bad bucket digest');
  return idx;
}

function rowHashOf(nameC1: string, keyC1: string, rowC1: string): string {
  return sha256Hex(`["row",${nameC1},${keyC1},${rowC1}]`);
}

function sortedEntries(bucket: ReadonlyMap<string, Entry>): Entry[] {
  return [...bucket.values()].sort((a, b) => compareUtf8(a.keyC1, b.keyC1));
}

function bucketHashOf(nameC1: string, bucketHex: string, bucket: ReadonlyMap<string, Entry>): string {
  const pairs = sortedEntries(bucket)
    .map((e) => `[${e.keyC1},"${e.rowHash}"]`)
    .join(',');
  return sha256Hex(`["bucket-v1",${nameC1},"${bucketHex}",[${pairs}]]`);
}

function tableHashOf(nameC1: string, bucketHashes: readonly string[]): string {
  return sha256Hex(`["table-v1",${nameC1},[${bucketHashes.map((h) => `"${h}"`).join(',')}]]`);
}

function rootOf(domain: Domain, tables: ReadonlyMap<TableName, TableData>): string {
  // DOMAIN_TABLES lists are in ascending byte order of the table name
  const pairs = DOMAIN_TABLES[domain]
    .map((name) => {
      const t = mustTable(tables, name);
      return `[${t.nameC1},"${t.hash}"]`;
    })
    .join(',');
  return sha256Hex(`["root-v1","${domain}",[${pairs}]]`);
}

function mustTable(tables: ReadonlyMap<TableName, TableData>, name: TableName): TableData {
  const t = tables.get(name);
  if (t === undefined) throw new InvariantError(`unknown table ${name}`);
  return t;
}

const EMPTY_BUCKET: ReadonlyMap<string, Entry> = new Map();
const emptyTableMemo = new Map<TableName, TableData>();

function emptyTable(name: TableName): TableData {
  let t = emptyTableMemo.get(name);
  if (t === undefined) {
    const nameC1 = canonicalize(name);
    const buckets: ReadonlyMap<string, Entry>[] = [];
    const bucketHashes: string[] = [];
    for (const hex of BUCKET_HEX) {
      buckets.push(EMPTY_BUCKET);
      bucketHashes.push(bucketHashOf(nameC1, hex, EMPTY_BUCKET));
    }
    t = { name, nameC1, buckets, bucketHashes, hash: tableHashOf(nameC1, bucketHashes), size: 0 };
    emptyTableMemo.set(name, t);
  }
  return t;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    if (Array.isArray(v)) {
      for (const item of v) deepFreeze(item);
    } else {
      for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    }
  }
  return v;
}

/**
 * Deep copy of a row or key that comes from outside this package (a stored
 * commit, a snapshot, a caller-built row), so that storing it never freezes or
 * aliases the caller's objects. Anything that is not a C1 value is passed
 * through and rejected later by canonicalization.
 */
export function cloneC1<T>(v: T): T {
  if (Array.isArray(v)) return v.map((item: unknown) => cloneC1(item)) as T;
  if (typeof v === 'object' && v !== null) {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      // defineProperty keeps a key such as "__proto__" an ordinary own property
      Object.defineProperty(out, k, {
        value: cloneC1((v as Record<string, unknown>)[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return v;
}

function canonicalKey(key: Key): string {
  if (typeof key !== 'string') {
    if (!Array.isArray(key) || key.length === 0 || key.some((p) => typeof p !== 'string')) {
      throw new InvariantError('row keys are strings or non-empty arrays of strings');
    }
  }
  return canonicalize(key);
}

function findEntry(t: TableData, keyC1: string): Entry | undefined {
  const bucket = t.buckets[bucketIndexOf(t.nameC1, keyC1)];
  return bucket === undefined ? undefined : bucket.get(keyC1);
}

function allEntries(t: TableData): Entry[] {
  const out: Entry[] = [];
  for (const bucket of t.buckets) for (const e of bucket.values()) out.push(e);
  return out.sort((a, b) => compareUtf8(a.keyC1, b.keyC1));
}

// ---------------------------------------------------------------------------
// Reader interface shared by WorldState, StateDraft and op overlays
// ---------------------------------------------------------------------------

export interface RowReader {
  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined;
}

export type KeyedRow<T extends TableName = TableName> = { readonly key: Key; readonly row: TableRows[T] };

export type StateDump = {
  readonly state: { readonly [table: string]: readonly (readonly [Key, Row])[] };
  readonly control: { readonly [table: string]: readonly (readonly [Key, Row])[] };
};

const INTERNAL = Symbol('WorldState.internal');

/**
 * Empty-bucket hashes for `recomputeRoots`, computed through the generic `H`.
 * Kept apart from the incremental path's own memo so the two stay independent.
 */
const scratchEmptyBucketMemo = new Map<string, string>();

function scratchEmptyBucketHash(table: TableName, bucketHex: string): string {
  const memoKey = `${table} ${bucketHex}`;
  let h = scratchEmptyBucketMemo.get(memoKey);
  if (h === undefined) {
    h = H('bucket-v1', table, bucketHex, []);
    scratchEmptyBucketMemo.set(memoKey, h);
  }
  return h;
}

/** Genesis prevHash and the logHead of a state that has no commit yet. */
export const ZERO_HASH = '0'.repeat(64);

// ---------------------------------------------------------------------------
// WorldState: immutable row sets + incrementally maintained hash tree
// ---------------------------------------------------------------------------

export class WorldState implements RowReader {
  readonly #tables: ReadonlyMap<TableName, TableData>;
  readonly stateRoot: string;
  readonly controlRoot: string;
  /** Number of the last commit applied to this state (-1 before genesis is sealed). */
  readonly commitNo: bigint;
  /** Hash of the last commit applied to this state. */
  readonly logHead: string;

  /** @internal use WorldState.empty / fromRows / StateDraft.build */
  constructor(
    token: symbol,
    tables: ReadonlyMap<TableName, TableData>,
    stateRoot: string,
    controlRoot: string,
    commitNo: bigint,
    logHead: string,
  ) {
    if (token !== INTERNAL) throw new InvariantError('WorldState cannot be constructed directly');
    this.#tables = tables;
    this.stateRoot = stateRoot;
    this.controlRoot = controlRoot;
    this.commitNo = commitNo;
    this.logHead = logHead;
    Object.freeze(this);
  }

  /** A state with every table present and empty. */
  static empty(): WorldState {
    const tables = new Map<TableName, TableData>();
    for (const name of ALL_TABLES) tables.set(name, emptyTable(name));
    return new WorldState(INTERNAL, tables, rootOf('state', tables), rootOf('control', tables), -1n, ZERO_HASH);
  }

  /**
   * Build a state from explicit rows (genesis, snapshot restore, tests).
   * Insertion order does not matter. Duplicate keys are rejected.
   */
  static fromRows(
    rows: Iterable<{ readonly table: TableName; readonly key: Key; readonly row: Row }>,
    head: { readonly commitNo: bigint; readonly logHead: string } = { commitNo: -1n, logHead: ZERO_HASH },
  ): WorldState {
    const draft = WorldState.empty().edit();
    for (const r of rows) {
      if (draft.get(r.table, r.key) !== undefined) {
        throw new InvariantError(`duplicate key in table ${r.table}: ${canonicalize(r.key)}`);
      }
      draft.put(r.table, cloneC1(r.key), cloneC1(r.row));
    }
    return draft.build().withHead(head.commitNo, head.logHead);
  }

  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined {
    const e = findEntry(mustTable(this.#tables, table), canonicalKey(key));
    return e === undefined ? undefined : (e.row as TableRows[T]);
  }

  /** All rows of a table in C1(key) byte order. */
  rows<T extends TableName>(table: T): TableRows[T][] {
    return allEntries(mustTable(this.#tables, table)).map((e) => e.row as TableRows[T]);
  }

  /** All [key,row] pairs of a table in C1(key) byte order. */
  entries<T extends TableName>(table: T): KeyedRow<T>[] {
    return allEntries(mustTable(this.#tables, table)).map((e) => ({ key: e.key, row: e.row as TableRows[T] }));
  }

  size(table: TableName): number {
    return mustTable(this.#tables, table).size;
  }

  tableHash(table: TableName): string {
    return mustTable(this.#tables, table).hash;
  }

  /** Start a copy-on-write edit. The receiver is never modified. */
  edit(): StateDraft {
    return new StateDraft(INTERNAL, this, this.#tables);
  }

  /** Same rows and roots, different head position. */
  withHead(commitNo: bigint, logHead: string): WorldState {
    return new WorldState(INTERNAL, this.#tables, this.stateRoot, this.controlRoot, commitNo, logHead);
  }

  /** Head projection (profile §8.2), without worldId. */
  head(): Head {
    const clock = this.get('clock', 'clock');
    const counters = this.get('counters', 'counters');
    const rules = this.get('rules', 'rules');
    if (clock === undefined || counters === undefined || rules === undefined) {
      throw new InvariantError('state has no clock/counters/rules row');
    }
    return {
      commitNo: this.commitNo.toString(),
      tick: clock.tick,
      lastAccept: counters.acceptSeq,
      lastDelta: counters.deltaSeq,
      enqueueSeq: counters.enqueueSeq,
      rules: rules.rules,
      stateRoot: this.stateRoot,
      controlRoot: this.controlRoot,
      logHead: this.logHead,
    };
  }

  /**
   * Recompute both roots from the rows alone, ignoring every cached bucket,
   * table and root hash, through the generic `H`.
   */
  recomputeRoots(): { stateRoot: string; controlRoot: string } {
    const root = (domain: Domain): string => {
      const tableHashes: [string, string][] = [];
      for (const name of [...DOMAIN_TABLES[domain]].sort(compareUtf8)) {
        const byBucket = new Map<string, { key: Key; keyC1: string; rowHash: string }[]>();
        for (const e of allEntries(mustTable(this.#tables, name))) {
          const b = H('bucket', name, e.key).slice(0, 2);
          const list = byBucket.get(b) ?? [];
          list.push({ key: e.key, keyC1: canonicalize(e.key), rowHash: H('row', name, e.key, e.row) });
          byBucket.set(b, list);
        }
        const bucketHashes = BUCKET_HEX.map((b) => {
          const list = byBucket.get(b);
          if (list === undefined) return scratchEmptyBucketHash(name, b);
          list.sort((x, y) => compareUtf8(x.keyC1, y.keyC1));
          return H(
            'bucket-v1',
            name,
            b,
            list.map((x) => [x.key, x.rowHash]),
          );
        });
        tableHashes.push([name, H('table-v1', name, bucketHashes)]);
      }
      return H('root-v1', domain, tableHashes);
    };
    return { stateRoot: root('state'), controlRoot: root('control') };
  }

  /** Every row of both domains, per table, in C1(key) byte order (snapshot shape of architecture §4.4). */
  dump(): StateDump {
    const part = (domain: Domain): { [table: string]: (readonly [Key, Row])[] } => {
      const out: { [table: string]: (readonly [Key, Row])[] } = {};
      for (const name of DOMAIN_TABLES[domain]) {
        out[name] = allEntries(mustTable(this.#tables, name)).map((e) => [e.key, e.row] as const);
      }
      return out;
    };
    return { state: part('state'), control: part('control') };
  }
}

// ---------------------------------------------------------------------------
// StateDraft: copy-on-write editor
// ---------------------------------------------------------------------------

export class StateDraft implements RowReader {
  readonly #base: WorldState;
  readonly #tables: Map<TableName, TableData>;
  readonly #ownedTables = new Set<TableName>();
  /** Buckets copied (and therefore possibly changed) per table. */
  readonly #dirty = new Map<TableName, Set<number>>();
  /** First before-image of every key touched through this draft. */
  readonly #first = new Map<TableName, Map<string, { readonly key: Key; readonly before: Entry | null }>>();
  #sealed = false;

  /** @internal use WorldState.edit */
  constructor(token: symbol, base: WorldState, tables: ReadonlyMap<TableName, TableData>) {
    if (token !== INTERNAL) throw new InvariantError('StateDraft cannot be constructed directly');
    this.#base = base;
    this.#tables = new Map(tables);
  }

  get<T extends TableName>(table: T, key: Key): TableRows[T] | undefined {
    const e = findEntry(mustTable(this.#tables, table), canonicalKey(key));
    return e === undefined ? undefined : (e.row as TableRows[T]);
  }

  rows<T extends TableName>(table: T): TableRows[T][] {
    return allEntries(mustTable(this.#tables, table)).map((e) => e.row as TableRows[T]);
  }

  /** Insert or replace a row. A put that leaves the row unchanged is a no-op. */
  put<T extends TableName>(table: T, key: Key, row: TableRows[T]): void {
    this.#assertOpen();
    const t = mustTable(this.#tables, table);
    const keyC1 = canonicalKey(key);
    const rowC1 = canonicalize(row);
    const idx = bucketIndexOf(t.nameC1, keyC1);
    const old = t.buckets[idx]?.get(keyC1);
    if (old !== undefined && old.rowC1 === rowC1) return;
    this.#remember(table, keyC1, key, old ?? null);
    const bucket = this.#writableBucket(table, idx);
    bucket.set(keyC1, {
      key: deepFreeze(key),
      keyC1,
      row: deepFreeze<Row>(row),
      rowC1,
      rowHash: rowHashOf(t.nameC1, keyC1, rowC1),
    });
    if (old === undefined) mustTable(this.#tables, table).size += 1;
  }

  /** Remove a row. Removing a missing row is a no-op. */
  delete(table: TableName, key: Key): void {
    this.#assertOpen();
    const t = mustTable(this.#tables, table);
    const keyC1 = canonicalKey(key);
    const idx = bucketIndexOf(t.nameC1, keyC1);
    const old = t.buckets[idx]?.get(keyC1);
    if (old === undefined) return;
    this.#remember(table, keyC1, key, old);
    this.#writableBucket(table, idx).delete(keyC1);
    mustTable(this.#tables, table).size -= 1;
  }

  /**
   * Net changes made through this draft in one domain: one element per row
   * (first before, final after), unchanged rows omitted, ordered by
   * (table byte order, C1(key) byte order) — profile §8.1 / §8.2.
   */
  changes(domain: Domain): RowChange[] {
    const out: RowChange[] = [];
    for (const table of DOMAIN_TABLES[domain]) {
      const touched = this.#first.get(table);
      if (touched === undefined) continue;
      const t = mustTable(this.#tables, table);
      const keys = [...touched.keys()].sort(compareUtf8);
      for (const keyC1 of keys) {
        const first = touched.get(keyC1);
        if (first === undefined) continue;
        const now = findEntry(t, keyC1) ?? null;
        if ((first.before?.rowC1 ?? null) === (now?.rowC1 ?? null)) continue;
        out.push({ table, key: first.key, before: first.before?.row ?? null, after: now?.row ?? null });
      }
    }
    return out;
  }

  /** Finish the edit: rehash dirty buckets, their tables and both roots. Head position is inherited. */
  build(): WorldState {
    this.#assertOpen();
    this.#sealed = true;
    let stateDirty = false;
    let controlDirty = false;
    for (const [table, buckets] of this.#dirty) {
      const t = mustTable(this.#tables, table);
      for (const idx of buckets) {
        const bucket = t.buckets[idx];
        const hex = BUCKET_HEX[idx];
        if (bucket === undefined || hex === undefined) throw new InvariantError('bucket index out of range');
        t.bucketHashes[idx] = bucketHashOf(t.nameC1, hex, bucket);
      }
      t.hash = tableHashOf(t.nameC1, t.bucketHashes);
      if (domainOf(table) === 'state') stateDirty = true;
      else controlDirty = true;
    }
    const stateRoot = stateDirty ? rootOf('state', this.#tables) : this.#base.stateRoot;
    const controlRoot = controlDirty ? rootOf('control', this.#tables) : this.#base.controlRoot;
    return new WorldState(INTERNAL, this.#tables, stateRoot, controlRoot, this.#base.commitNo, this.#base.logHead);
  }

  #assertOpen(): void {
    if (this.#sealed) throw new InvariantError('StateDraft was already built');
  }

  #remember(table: TableName, keyC1: string, key: Key, before: Entry | null): void {
    let touched = this.#first.get(table);
    if (touched === undefined) {
      touched = new Map();
      this.#first.set(table, touched);
    }
    if (!touched.has(keyC1)) touched.set(keyC1, { key: before?.key ?? key, before });
  }

  #writableBucket(table: TableName, idx: number): Map<string, Entry> {
    let t = mustTable(this.#tables, table);
    if (!this.#ownedTables.has(table)) {
      t = { ...t, buckets: [...t.buckets], bucketHashes: [...t.bucketHashes] };
      this.#tables.set(table, t);
      this.#ownedTables.add(table);
    }
    let dirty = this.#dirty.get(table);
    if (dirty === undefined) {
      dirty = new Set();
      this.#dirty.set(table, dirty);
    }
    if (!dirty.has(idx)) {
      const copy = new Map(t.buckets[idx]);
      t.buckets[idx] = copy;
      dirty.add(idx);
      return copy;
    }
    return t.buckets[idx] as Map<string, Entry>;
  }
}
