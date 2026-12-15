import { canonicalize, isHex64, isIntString } from '@mw/canon';
import { CorruptHistoryError, G1_TABLES, G2_TABLES, GEN_G2_DIGEST, WorldState, cloneC1, commitHashOf, generatorOf, isTableName } from '@mw/core';
import type {
  CommitBundle,
  CommitRecord,
  DeltaRecord,
  Domain,
  Head,
  Key,
  Row,
  TableName,
  TableSet,
  WorldParams,
} from '@mw/core';

/** Manifest-level inputs of a world: what Genesis is regenerated from, and whose history this is. */
export type HistoryManifest = {
  readonly worldId: string;
  readonly seed: string;
  /** Parameters of the world's generator (`g1-params-v2` or `g2-params-v1`). */
  readonly params: WorldParams;
};

/**
 * One recorded commit as a store or archive holds it (architecture §4.4:
 * `{"hash","prevHash","record","deltas"}`). A core `CommitBundle` is accepted
 * as is; its `stateChanges` / `controlChanges` are never read.
 */
export type RecordedCommit = {
  readonly record: CommitRecord;
  readonly hash: string;
  readonly prevHash: string;
  readonly deltas: readonly DeltaRecord[];
};

type TableDump = { readonly [table: string]: readonly (readonly [Key, Row])[] };

/** A restore point: every row of both domains plus the head, at exactly `commitNo` (architecture §4.4). */
export type Snapshot = {
  readonly commitNo: string;
  readonly head: Head;
  readonly state: TableDump;
  readonly control: TableDump;
};

/**
 * Read-only view of a recorded history. SQLite stores and archives implement
 * it; replay and verify know nothing else about storage. All methods are
 * synchronous and must be free of side effects.
 */
export interface HistorySource {
  manifest(): HistoryManifest;
  /** Number of the last recorded commit, or null when nothing is recorded. */
  lastCommitNo(): bigint | null;
  /** The commit with exactly this number, or undefined when the source does not hold it. */
  commit(commitNo: bigint): RecordedCommit | undefined;
  /** Commit numbers at which snapshots exist, ascending. */
  snapshotCommitNos(): readonly bigint[];
  /** The snapshot taken at exactly this commit, or undefined. */
  snapshot(commitNo: bigint): Snapshot | undefined;
}

/** The requested commit, tick or snapshot lies outside what the source holds. */
export class HistoryRangeError extends Error {
  readonly code = 'OUT_OF_RANGE';

  constructor(message: string) {
    super(message);
    this.name = 'HistoryRangeError';
  }
}

/** Take a snapshot of a state (rows of both domains + head). */
export function snapshotOf(state: WorldState): Snapshot {
  const dump = state.dump();
  return { commitNo: state.commitNo.toString(), head: state.head(), state: dump.state, control: dump.control };
}

function rowsOf(part: unknown, domain: Domain, commitNo: string, set: TableSet): { table: TableName; key: Key; row: Row }[] {
  if (typeof part !== 'object' || part === null || Array.isArray(part)) {
    throw new CorruptHistoryError(`snapshot ${commitNo}: ${domain} section is not an object`, { commitNo });
  }
  const tables = part as { readonly [t: string]: unknown };
  const names = Object.keys(tables);
  const expected = set[domain];
  if (names.length !== expected.length || !expected.every((t) => Object.hasOwn(tables, t))) {
    throw new CorruptHistoryError(`snapshot ${commitNo}: ${domain} section does not hold exactly the ${domain} tables`, { commitNo });
  }
  const out: { table: TableName; key: Key; row: Row }[] = [];
  for (const table of expected) {
    const list = tables[table];
    if (!isTableName(table) || !Array.isArray(list)) {
      throw new CorruptHistoryError(`snapshot ${commitNo}: table ${table} is not a row list`, { commitNo, table });
    }
    for (const pair of list as readonly unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new CorruptHistoryError(`snapshot ${commitNo}: malformed row entry in ${table}`, { commitNo, table });
      }
      const [key, row] = pair as [Key, Row];
      out.push({ table, key, row });
    }
  }
  return out;
}

/** The generator digest named by the rules row of a snapshot's control section, read defensively. */
function snapshotGen(control: unknown): unknown {
  const list: unknown = typeof control === 'object' && control !== null ? (control as { rules?: unknown }).rules : undefined;
  const entry: unknown = Array.isArray(list) ? (list as unknown[])[0] : undefined;
  const row: unknown = Array.isArray(entry) ? (entry as unknown[])[1] : undefined;
  return typeof row === 'object' && row !== null ? (row as { gen?: unknown }).gen : undefined;
}

/**
 * Rebuild a state from a snapshot and check that the snapshot is internally
 * consistent: both roots and every head field must follow from the rows.
 * The snapshot must hold exactly the tables of the generator its rules row
 * names (g2's set for a g2 world, g1's otherwise). Throws CorruptHistoryError
 * otherwise. This checks the snapshot against itself only; whether it belongs
 * to a given history is checked by the caller.
 */
export function restoreSnapshot(snapshot: Snapshot): WorldState {
  const commitNo = typeof snapshot.commitNo === 'string' ? snapshot.commitNo : '?';
  const corrupt = (msg: string): never => {
    throw new CorruptHistoryError(`snapshot ${commitNo}: ${msg}`, { commitNo });
  };
  if (!isIntString(snapshot.commitNo)) return corrupt('commitNo is not an IntString');
  const head: unknown = snapshot.head;
  if (typeof head !== 'object' || head === null) return corrupt('head is missing');
  const logHead = (head as { logHead?: unknown }).logHead;
  if (!isHex64(logHead)) return corrupt('head.logHead is not a Hex64');
  const set = snapshotGen(snapshot.control) === GEN_G2_DIGEST ? G2_TABLES : G1_TABLES;

  let state: WorldState;
  try {
    const rows = [...rowsOf(snapshot.state, 'state', commitNo, set), ...rowsOf(snapshot.control, 'control', commitNo, set)];
    state = WorldState.fromRows(rows, { commitNo: BigInt(snapshot.commitNo), logHead }, set);
  } catch (e) {
    if (e instanceof CorruptHistoryError) throw e;
    return corrupt(`rows cannot be loaded (${e instanceof Error ? e.message : 'unknown error'})`);
  }
  const actual = state.head();
  const recorded = head as { readonly [field: string]: unknown };
  for (const field of Object.keys(actual) as (keyof Head)[]) {
    if (recorded[field] !== actual[field]) return corrupt(`head.${field} does not follow from the rows`);
  }
  return state;
}

/**
 * A snapshot must stand on the commit it names (architecture §11). When the
 * source holds that commit (`anchor`), the snapshot's log head must be the
 * commit's hash, the commit's hash must be the hash of its record, and the
 * snapshot's stateRoot, controlRoot, tick and rules must be the values that
 * record states. A snapshot that is consistent with itself but contradicts the
 * commit is CORRUPT_HISTORY. Without an anchor (a tail-only source) nothing can
 * be compared and the snapshot is taken on trust by the caller.
 *
 * Both roots pin every row of both domains, so the head counters (lastAccept,
 * lastDelta, enqueueSeq), which `restoreSnapshot` derives from the rows, are
 * pinned too.
 */
export function checkSnapshotAnchor(snapshot: Snapshot, anchor: RecordedCommit): void {
  const commitNo = snapshot.commitNo;
  const corrupt = (msg: string): never => {
    throw new CorruptHistoryError(`snapshot ${commitNo}: ${msg}`, { commitNo });
  };
  const head = snapshot.head;
  const record: { readonly [field: string]: unknown } = anchor.record;
  if (anchor.hash !== head.logHead) corrupt(`its log head is not the hash of commit ${commitNo}`);
  if (record['commitNo'] !== commitNo) corrupt(`the commit it stands on says it is commit ${String(record['commitNo'])}`);
  let rehashed: string;
  try {
    rehashed = commitHashOf(anchor.prevHash, anchor.record);
  } catch {
    return corrupt(`the record of commit ${commitNo} is malformed`);
  }
  if (rehashed !== anchor.hash) corrupt(`commit ${commitNo} does not hash to the log head the snapshot names`);
  if (head.stateRoot !== record['stateRoot']) corrupt(`its stateRoot is not the stateRoot recorded by commit ${commitNo}`);
  if (head.controlRoot !== record['controlRoot']) corrupt(`its controlRoot is not the controlRoot recorded by commit ${commitNo}`);
  if (head.tick !== record['tickAfter']) corrupt(`its tick is not the tick commit ${commitNo} ends at`);
  if (head.rules !== record['rules']) corrupt(`its rules are not the rules recorded by commit ${commitNo}`);
}

/** Bring a recorded commit into the shape `applyCommit` takes. */
export function asBundle(commit: RecordedCommit): CommitBundle {
  return {
    record: commit.record,
    hash: commit.hash,
    prevHash: commit.prevHash,
    deltas: commit.deltas,
    stateChanges: [],
    controlChanges: [],
  };
}

/**
 * In-memory HistorySource for tests and tooling. Commits and snapshots are
 * deep-copied on the way in and on every read, the way a real store hands out
 * data: callers can never alias or freeze what the source holds.
 */
export class MemoryHistory implements HistorySource {
  readonly #manifest: HistoryManifest;
  readonly #commits = new Map<bigint, RecordedCommit>();
  readonly #snapshots = new Map<bigint, Snapshot>();

  constructor(manifest: HistoryManifest, commits: Iterable<RecordedCommit> = [], snapshots: Iterable<Snapshot> = []) {
    this.#manifest = manifest;
    for (const c of commits) this.put(c);
    for (const s of snapshots) this.putSnapshot(s);
  }

  /** Store (or overwrite) a commit under its own `record.commitNo`. */
  put(commit: RecordedCommit): this {
    const copy = cloneC1({ hash: commit.hash, prevHash: commit.prevHash, record: commit.record, deltas: commit.deltas });
    this.#commits.set(BigInt(commit.record.commitNo), copy);
    return this;
  }

  /** Remove a commit (to build histories with gaps or truncated tails). */
  remove(commitNo: bigint): this {
    this.#commits.delete(commitNo);
    return this;
  }

  putSnapshot(snapshot: Snapshot): this {
    this.#snapshots.set(BigInt(snapshot.commitNo), cloneC1(snapshot));
    return this;
  }

  manifest(): HistoryManifest {
    return this.#manifest;
  }

  lastCommitNo(): bigint | null {
    let last: bigint | null = null;
    for (const n of this.#commits.keys()) if (last === null || n > last) last = n;
    return last;
  }

  commit(commitNo: bigint): RecordedCommit | undefined {
    const stored = this.#commits.get(commitNo);
    return stored === undefined ? undefined : cloneC1(stored);
  }

  snapshotCommitNos(): readonly bigint[] {
    return [...this.#snapshots.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  snapshot(commitNo: bigint): Snapshot | undefined {
    const stored = this.#snapshots.get(commitNo);
    return stored === undefined ? undefined : cloneC1(stored);
  }
}

/** Human-readable list of the generators this build implements, for UNSUPPORTED_VERSION details. */
export const IMPLEMENTED_GENERATORS = 'generator g1 version 2 and generator g2 version 10';

/**
 * The generator digest a history names at its starting point when that is a
 * Hex64 other than the generators this build implements (g1 version 2, g2
 * version 10), else null: `record.input.gen` of commit 0, or the `gen` of the
 * snapshot's rules row. Such a history (for example one made under profile v1)
 * cannot be regenerated or evaluated here: UNSUPPORTED_VERSION (profile
 * §13.3), not CORRUPT_HISTORY. Reads the raw source defensively; anything
 * malformed is left to the regular checks.
 */
export function foreignGenerator(source: HistorySource, fromSnapshot: bigint | null): string | null {
  let gen: unknown;
  if (fromSnapshot === null) {
    const input: unknown = (source.commit(0n)?.record as { input?: unknown } | undefined)?.input;
    gen = typeof input === 'object' && input !== null ? (input as { gen?: unknown }).gen : undefined;
  } else {
    gen = snapshotGen(source.snapshot(fromSnapshot)?.control);
  }
  return isHex64(gen) && generatorOf(gen) === undefined ? gen : null;
}

/** C1 text of a value, or null when it is not a C1 value (e.g. a tampered record holding a JSON number). */
export function c1OrNull(v: unknown): string | null {
  try {
    return canonicalize(v);
  } catch {
    return null;
  }
}
