// Snapshot files, archives (arch-v1.1, directory form) and restore (architecture §4.4, §11, spec §10).
//
//   <C>/manifest.json            published last (written under a temporary name, checked, renamed)
//   <C>/manifest.sha256          SHA-256 of manifest.json: the independent check value of the generation
//   <C>/rules/bundle.json        generator / rules / canon / rng descriptors and digests, engine versions,
//                                the interpreter set (every file with length and SHA-256; git commit id if known)
//   <C>/rules/package-lock.json  byte copy of the lockfile the engine was installed from (when available)
//   <C>/rules/interpreter/<pkg>/src/...  the source files of @mw/canon, @mw/core and @mw/verify
//   <C>/history/commits.jsonl    one commit per line: {"hash","prevHash","record","deltas"} in C1, LF-terminated
//   <C>/snapshots/<commitNo>.json  restore point at the last commit
//
// An archive directory without manifest.json is unpublished and is never read.
// World attribution lives in the manifest (spec §13.3); a snapshot file also
// names its world, because two worlds generated from the same inputs have the
// same rows, roots and commit hashes and could otherwise not be told apart.
//
// Nothing here holds the whole history in memory or in one string: commits.jsonl
// is written line by line with an incremental SHA-256, read with a line scanner,
// and served to replay / verify / restore one commit at a time from an index of
// line offsets (8 bytes per commit).
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, compareUtf8, isHex64, isIntString, parseStrict } from '@mw/canon';
import type { CValue } from '@mw/canon';
import {
  CANON_VERSION,
  CorruptHistoryError,
  GEN_G1_DIGEST,
  InvariantError,
  RNG_VERSION,
  UnsupportedVersionError,
  ZERO_HASH,
  applyCommit,
  commitHashOf,
  defaultRegistry,
  deltaDigestOf,
  genesis,
  makeEnv,
} from '@mw/core';
import type { CommitBundle, Head, RuleRegistry } from '@mw/core';
import { asBundle, replay, restoreSnapshot, snapshotOf, verify } from '@mw/verify';
import type { HistoryManifest, HistorySource, RecordedCommit, Snapshot } from '@mw/verify';
import { betterSqlite3Driver } from './better-sqlite3-driver.ts';
import type { SqlDriver } from './driver.ts';
import { ArchiveError, StoreError, fsCodeOf, messageOf } from './errors.ts';
import type { FaultHook } from './fault.ts';
import { LOCK_FILE, WriterLock } from './lock.ts';
import { ARCHIVE_FORMAT, ENGINE_ABI, validateManifest } from './manifest.ts';
import type { WorldManifest } from './manifest.ts';
import { DB_FILE, STORE_SCHEMA } from './schema.ts';
import { createWorldFile, netStateChanges, openReader, openWriterFile, runtimeUnicodeVersion } from './store.ts';
import { ensureDirectory, fsyncDirectory, fsyncFile, targetState } from './target.ts';

export const SNAPSHOT_SCHEMA = 'mw-snapshot-v1';
export const RULES_BUNDLE_SCHEMA = 'rules-bundle-v1';
export const ARCHIVE_MANIFEST = 'manifest.json';
export const ARCHIVE_MANIFEST_DIGEST = 'manifest.sha256';
export const ARCHIVE_COMMITS = 'history/commits.jsonl';
export const ARCHIVE_BUNDLE = 'rules/bundle.json';
export const ARCHIVE_LOCKFILE = 'rules/package-lock.json';
export const ARCHIVE_INTERPRETER = 'rules/interpreter';

/** The packages whose sources make up the interpreter set of an archive, in this order. */
const INTERPRETER_PACKAGES: readonly { readonly name: string; readonly dir: string }[] = [
  { name: '@mw/canon', dir: 'canon' },
  { name: '@mw/core', dir: 'core' },
  { name: '@mw/verify', dir: 'verify' },
];

/** A restore point in a file: the snapshot of architecture §4.4 plus the world it belongs to. */
export type SnapshotFile = Snapshot & {
  readonly schema: typeof SNAPSHOT_SCHEMA;
  readonly worldId: string;
  readonly lineageId: string;
  readonly genesisHash: string;
};

export type ArchiveFileEntry = { readonly path: string; readonly bytes: string; readonly sha256: string };

export type ArchiveManifest = {
  readonly schema: typeof ARCHIVE_FORMAT;
  readonly world: WorldManifest;
  readonly genesisHash: string;
  readonly firstCommitNo: string;
  readonly lastCommitNo: string;
  readonly tick: string;
  readonly lastDelta: string;
  readonly stateRoot: string;
  readonly controlRoot: string;
  readonly logHead: string;
  /** Every file of the archive except manifest.json and manifest.sha256, by path. */
  readonly files: readonly ArchiveFileEntry[];
  /** Every rules digest that appears in the history, ascending. */
  readonly rulesDependencies: readonly string[];
};

export type ArchiveOptions = {
  readonly driver?: SqlDriver;
  /** Used to describe the rule bundles of the history (writeArchive) and to require them (restore). Default: r2 version 1 only. */
  readonly registry?: RuleRegistry;
  /** Lockfile to copy into the archive. Default: the repository's package-lock.json, when it exists. */
  readonly lockfilePath?: string;
  /** When given, an archive of any other world is refused with NOT_AVAILABLE (openArchive, restoreArchive). */
  readonly expectWorldId?: string;
  /** restoreArchive only: fault hook of the writer that builds the staging database (tests). Default: none. */
  readonly fault?: FaultHook | null;
};

export type SnapshotResult = {
  readonly path: string;
  readonly worldId: string;
  readonly commitNo: string;
  readonly head: Head;
  readonly bytes: string;
  readonly sha256: string;
};

export type ArchiveResult = {
  readonly path: string;
  /** SHA-256 of manifest.json. Keep it somewhere else: it is what proves the generation is the one that was written. */
  readonly manifestDigest: string;
  readonly manifest: ArchiveManifest;
};

export type RestoreResult = {
  readonly path: string;
  readonly worldId: string;
  readonly lineageId: string;
  readonly manifestDigest: string;
  readonly commits: string;
  readonly head: Head;
};

/** Buffer sizes of archive I/O: the scan chunk and the read window of commits.jsonl. */
export type ArchiveIo = { readonly chunkBytes: number; readonly windowBytes: number };

const DEFAULT_IO: ArchiveIo = { chunkBytes: 1024 * 1024, windowBytes: 4 * 1024 * 1024 };

/** The longest commit line that can be read (V8's maximum string length). */
const MAX_LINE_BYTES = 0x1fffffe8;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
}

/** Write a new file and force it to disk. Fails if the file exists. */
function writeNew(path: string, data: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'wx');
  try {
    writeAll(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace the contents of a file this process owns and force it to disk. */
function writeOver(path: string, data: Uint8Array): void {
  const fd = openSync(path, 'w');
  try {
    writeAll(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Relative paths (with forward slashes) of every file under `dir`, sorted. */
function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort(compareUtf8);
}

function parseC1File(bytes: Uint8Array, check: string, what: string): CValue {
  try {
    return parseStrict(bytes);
  } catch (e) {
    throw new ArchiveError('CORRUPT_HISTORY', check, `${what} is not strict JSON without numbers (${messageOf(e)})`, e);
  }
}

/** A value for an error message. */
function show(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function sameHead(a: Head, b: Head): boolean {
  return canonicalize(a) === canonicalize(b);
}

// ---------------------------------------------------------------------------
// streaming file I/O
// ---------------------------------------------------------------------------

/** Length and SHA-256 of a file, read in chunks. */
function hashFile(path: string, chunkBytes: number = DEFAULT_IO.chunkBytes): { bytes: number; sha256: string } {
  const hash = createHash('sha256');
  const { bytes } = scanLines(path, null, { chunkBytes, onBytes: (chunk) => hash.update(chunk) });
  return { bytes, sha256: hash.digest('hex') };
}

export type ScanResult = {
  /** Bytes read (the file length). */
  readonly bytes: number;
  /** Offset just after the last line feed: the end of the last complete line. */
  readonly end: number;
};

/**
 * @internal Read a file front to back in chunks of `chunkBytes`. Every chunk is given to
 * `onBytes`; every LF-terminated line (without its LF) to `onLine` together with its byte
 * offset. `onLine` returning false stops the line splitting (the rest of the file is still
 * read and given to `onBytes`). A line longer than `maxLine` bytes is not assembled: `onTooLong`
 * is called with its 1-based number and the splitting stops. The line buffer handed to
 * `onLine` is only valid during the call.
 */
export function scanLines(
  path: string,
  onLine: ((line: Buffer, offset: number) => boolean) | null,
  options: { readonly chunkBytes?: number; readonly onBytes?: (chunk: Buffer) => void; readonly maxLine?: number; readonly onTooLong?: (lineNo: number) => void } = {},
): ScanResult {
  const chunkBytes = options.chunkBytes ?? DEFAULT_IO.chunkBytes;
  const maxLine = options.maxLine ?? MAX_LINE_BYTES;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    let pos = 0; // file offset of buf[0]
    let lineStart = 0; // file offset of the line being assembled
    let lineNo = 1;
    let parts: Buffer[] = [];
    let partsLength = 0;
    let splitting = onLine !== null;
    for (;;) {
      const n = readSync(fd, buf, 0, chunkBytes, null);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      options.onBytes?.(chunk);
      let from = 0;
      while (splitting && onLine !== null) {
        const nl = chunk.indexOf(0x0a, from);
        if (nl === -1) break;
        const piece = chunk.subarray(from, nl);
        const line = partsLength === 0 ? piece : Buffer.concat([...parts, piece], partsLength + piece.length);
        parts = [];
        partsLength = 0;
        if (line.length > maxLine) {
          options.onTooLong?.(lineNo);
          splitting = false;
          break;
        }
        if (!onLine(line, lineStart)) splitting = false;
        from = nl + 1;
        lineStart = pos + from;
        lineNo += 1;
      }
      if (splitting && from < n) {
        if (partsLength + (n - from) > maxLine) {
          options.onTooLong?.(lineNo);
          splitting = false;
          parts = [];
          partsLength = 0;
        } else {
          parts.push(Buffer.from(chunk.subarray(from))); // copied: the read buffer is reused
          partsLength += n - from;
        }
      }
      pos += n;
    }
    return { bytes: pos, end: lineStart };
  } finally {
    closeSync(fd);
  }
}

/** A growable list of non-negative integers below 2^53 (line offsets), 8 bytes each. */
class OffsetIndex {
  #data = new Float64Array(1024);
  #length = 0;

  push(v: number): void {
    if (this.#length === this.#data.length) {
      const next = new Float64Array(this.#data.length * 2);
      next.set(this.#data);
      this.#data = next;
    }
    this.#data[this.#length] = v;
    this.#length += 1;
  }

  get length(): number {
    return this.#length;
  }

  at(i: number): number {
    const v = i >= 0 && i < this.#length ? this.#data[i] : undefined;
    if (v === undefined) throw new RangeError(`offset ${String(i)} is out of range`);
    return v;
  }
}

/**
 * @internal The lines of a checked commits.jsonl, read on demand through a window of
 * `windowBytes` (or one line, when a line is longer). Line n is [offset n, offset n+1 - 1).
 */
export class CommitLines {
  readonly path: string;
  readonly #offsets: OffsetIndex;
  readonly #windowBytes: number;
  #window: { readonly start: number; readonly bytes: Buffer } | null = null;

  /** @param offsets the start of every line, followed by the end of the last line (count + 1 entries). */
  constructor(path: string, offsets: OffsetIndex, windowBytes: number) {
    this.path = path;
    this.#offsets = offsets;
    this.#windowBytes = windowBytes;
  }

  get count(): number {
    return this.#offsets.length - 1;
  }

  /** The bytes of line n, without its LF. Valid until the next call. */
  line(n: number): Buffer {
    const start = this.#offsets.at(n);
    const end = this.#offsets.at(n + 1) - 1;
    let w = this.#window;
    if (w === null || start < w.start || end > w.start + w.bytes.length) {
      const size = Math.max(this.#windowBytes, end - start);
      const buf = Buffer.allocUnsafe(size);
      const fd = openSync(this.path, 'r');
      let got = 0;
      try {
        while (got < size) {
          const read = readSync(fd, buf, got, size - got, start + got);
          if (read === 0) break;
          got += read;
        }
      } finally {
        closeSync(fd);
      }
      if (got < end - start) {
        throw new CorruptHistoryError(`commit ${String(n)}: ${ARCHIVE_COMMITS} is shorter than when it was checked`, { commitNo: String(n) });
      }
      w = { start, bytes: buf.subarray(0, got) };
      this.#window = w;
    }
    return w.bytes.subarray(start - w.start, end - w.start);
  }
}

// ---------------------------------------------------------------------------
// snapshot files
// ---------------------------------------------------------------------------

function snapshotFileOf(manifest: WorldManifest, snapshot: Snapshot): SnapshotFile {
  return {
    schema: SNAPSHOT_SCHEMA,
    worldId: manifest.worldId,
    lineageId: manifest.lineageId,
    genesisHash: manifest.genesisHash,
    commitNo: snapshot.commitNo,
    head: snapshot.head,
    state: snapshot.state,
    control: snapshot.control,
  };
}

const SNAPSHOT_KEYS = ['schema', 'worldId', 'lineageId', 'genesisHash', 'commitNo', 'head', 'state', 'control'];

/**
 * The generator digest named by the `rules` row of a snapshot's control section when it is a
 * Hex64 other than generator g1 version 2, else null. Read defensively: anything malformed is
 * left to the regular consistency checks.
 */
function foreignSnapshotGenerator(control: unknown): string | null {
  const list: unknown = isRecord(control) ? control['rules'] : undefined;
  const entry: unknown = Array.isArray(list) ? (list as unknown[])[0] : undefined;
  const row: unknown = Array.isArray(entry) ? (entry as unknown[])[1] : undefined;
  const gen: unknown = isRecord(row) ? row['gen'] : undefined;
  return isHex64(gen) && gen !== GEN_G1_DIGEST ? gen : null;
}

function asSnapshotFile(value: CValue, what: string): SnapshotFile {
  if (!isRecord(value) || !hasExactKeys(value, SNAPSHOT_KEYS)) {
    throw new ArchiveError('CORRUPT_HISTORY', 'snapshot', `${what} does not have the fields of ${SNAPSHOT_SCHEMA}`);
  }
  if (value['schema'] !== SNAPSHOT_SCHEMA) {
    throw new ArchiveError('UNSUPPORTED_VERSION', 'snapshot', `${what} has schema ${show(value['schema'])}, expected ${SNAPSHOT_SCHEMA}`);
  }
  if (typeof value['worldId'] !== 'string' || typeof value['lineageId'] !== 'string' || !isHex64(value['genesisHash'])) {
    throw new ArchiveError('CORRUPT_HISTORY', 'snapshot', `${what} does not name its world`);
  }
  const file = value as unknown as SnapshotFile;
  const foreign = foreignSnapshotGenerator(value['control']);
  if (foreign !== null) {
    // a restore point of a world made under another implementation profile (v1): not corrupt, not supported
    throw new ArchiveError(
      'UNSUPPORTED_VERSION',
      'snapshot',
      `${what} was made by generator digest ${foreign}; this build implements generator g1 version 2 (${GEN_G1_DIGEST}) only`,
    );
  }
  try {
    restoreSnapshot(file); // rows, both roots and every head field must agree with each other
  } catch (e) {
    throw new ArchiveError('CORRUPT_HISTORY', 'snapshot', `${what}: ${messageOf(e)}`, e);
  }
  return file;
}

/** Read and check a snapshot file (strict parse, shape, internal consistency of rows, roots and head). */
export function readSnapshotFile(path: string): SnapshotFile {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    throw new ArchiveError('INVALID_DECLARATION', 'snapshot', `cannot read ${path} (${messageOf(e)})`, e);
  }
  return asSnapshotFile(parseC1File(bytes, 'snapshot', path), path);
}

/**
 * The snapshot of a file as a HistorySource snapshot, after checking that the
 * file belongs to `world`. A snapshot of another world is NOT_AVAILABLE: the
 * same roots or the same seed never make two worlds the same world.
 */
export function bindSnapshot(file: SnapshotFile, world: { readonly worldId: string; readonly lineageId: string; readonly genesisHash: string }): Snapshot {
  if (file.worldId !== world.worldId || file.lineageId !== world.lineageId || file.genesisHash !== world.genesisHash) {
    throw new ArchiveError('NOT_AVAILABLE', 'world', 'the snapshot belongs to another world');
  }
  return { commitNo: file.commitNo, head: file.head, state: file.state, control: file.control };
}

/**
 * Write a single restore-point file at the current head of the world in `dir`.
 * Everything is read in ONE read transaction (rows, head, manifest), the rows
 * are verified against the head, the file is written under a temporary name,
 * read back and checked, and only then given its final name.
 * Refuses to overwrite an existing file.
 */
export function writeSnapshot(dir: string, outFile: string, options: Pick<ArchiveOptions, 'driver'> = {}): SnapshotResult {
  const out = resolve(outFile);
  if (existsSync(out)) throw new ArchiveError('INVALID_DECLARATION', 'target', `${out} already exists`);
  const reader = openReader(dir, options.driver === undefined ? {} : { driver: options.driver });
  let file: SnapshotFile;
  try {
    file = reader.withReadSnapshot((view) => snapshotFileOf(view.readManifest(), snapshotOf(view.loadState())));
  } finally {
    reader.close();
  }
  const text = `${canonicalize(file)}\n`;
  const tmp = `${out}.tmp-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
  try {
    writeNew(tmp, text);
    const written = readFileSync(tmp);
    const reread = asSnapshotFile(parseC1File(written, 'snapshot', tmp), tmp);
    if (!sameHead(reread.head, file.head)) throw new ArchiveError('CORRUPT_HISTORY', 'snapshot', 'the written file does not read back as written');
    if (existsSync(out)) throw new ArchiveError('INVALID_DECLARATION', 'target', `${out} already exists`);
    renameSync(tmp, out);
    return { path: out, worldId: file.worldId, commitNo: file.commitNo, head: file.head, bytes: String(written.length), sha256: sha256(written) };
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// ---------------------------------------------------------------------------
// reading an archive
// ---------------------------------------------------------------------------

const MANIFEST_KEYS = [
  'schema',
  'world',
  'genesisHash',
  'firstCommitNo',
  'lastCommitNo',
  'tick',
  'lastDelta',
  'stateRoot',
  'controlRoot',
  'logHead',
  'files',
  'rulesDependencies',
];
const SAFE_SEGMENT = '[A-Za-z0-9_-][A-Za-z0-9._-]*'; // no "." or ".." segments, no separators
const FILE_PATH_RE = new RegExp(
  `^(history/commits\\.jsonl|rules/bundle\\.json|rules/package-lock\\.json|snapshots/(0|[1-9][0-9]*)\\.json|rules/interpreter/(canon|core|verify)/src/(${SAFE_SEGMENT}/)*${SAFE_SEGMENT})$`,
);
const GIT_COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function asArchiveManifest(value: CValue): ArchiveManifest {
  const bad = (msg: string): never => {
    throw new ArchiveError('CORRUPT_HISTORY', 'manifest', msg);
  };
  if (!isRecord(value)) return bad('manifest.json is not an object');
  if (value['schema'] !== ARCHIVE_FORMAT) {
    throw new ArchiveError('UNSUPPORTED_VERSION', 'manifest', `archive format ${show(value['schema'])} is not ${ARCHIVE_FORMAT}`);
  }
  if (!hasExactKeys(value, MANIFEST_KEYS)) return bad('manifest.json has unknown or missing fields');
  try {
    validateManifest(value['world']);
  } catch (e) {
    // an archive of a world made under another implementation profile (v1): UNSUPPORTED_VERSION (profile v2 §13.3)
    if (e instanceof StoreError && e.code === 'UNSUPPORTED_WORLD') throw new ArchiveError('UNSUPPORTED_VERSION', 'manifest', messageOf(e), e);
    return bad(`world manifest: ${messageOf(e)}`);
  }
  for (const f of ['genesisHash', 'stateRoot', 'controlRoot', 'logHead']) if (!isHex64(value[f])) return bad(`${f} must be a Hex64`);
  for (const f of ['firstCommitNo', 'lastCommitNo', 'tick', 'lastDelta']) if (!isIntString(value[f])) return bad(`${f} must be an IntString`);
  const files = value['files'];
  if (!Array.isArray(files)) return bad('files must be an array');
  const seen = new Set<string>();
  for (const entry of files as readonly unknown[]) {
    if (!isRecord(entry) || !hasExactKeys(entry, ['path', 'bytes', 'sha256'])) return bad('malformed file entry');
    const path = entry['path'];
    if (typeof path !== 'string' || !FILE_PATH_RE.test(path)) return bad(`unexpected file name ${show(path)}`);
    if (seen.has(path)) return bad(`file ${path} is listed twice`);
    seen.add(path);
    if (!isIntString(entry['bytes']) || !isHex64(entry['sha256'])) return bad(`file ${path} has a malformed length or digest`);
  }
  const deps = value['rulesDependencies'];
  if (!Array.isArray(deps) || !deps.every((d) => isHex64(d))) return bad('rulesDependencies must be an array of Hex64');
  return value as unknown as ArchiveManifest;
}

function asRecordedCommit(value: CValue, lineNo: number): RecordedCommit {
  if (!isRecord(value) || !hasExactKeys(value, ['hash', 'prevHash', 'record', 'deltas'])) {
    throw new ArchiveError('CORRUPT_HISTORY', 'commits', `line ${String(lineNo)} does not have exactly hash, prevHash, record, deltas`);
  }
  if (!isHex64(value['hash']) || !isHex64(value['prevHash']) || !isRecord(value['record']) || !Array.isArray(value['deltas'])) {
    throw new ArchiveError('CORRUPT_HISTORY', 'commits', `line ${String(lineNo)} is malformed`);
  }
  return value as unknown as RecordedCommit;
}

/** A commit line of a checked archive, read again (one commit at a time) for replay / verify / restore. */
function commitOfLine(line: Buffer, commitNo: number): RecordedCommit {
  const no = String(commitNo);
  let commit: RecordedCommit;
  try {
    commit = asRecordedCommit(parseStrict(line), commitNo + 1);
  } catch (e) {
    throw new CorruptHistoryError(`commit ${no}: ${ARCHIVE_COMMITS} changed after it was checked (${messageOf(e)})`, { commitNo: no });
  }
  if (commit.record.commitNo !== no) {
    throw new CorruptHistoryError(`commit ${no}: ${ARCHIVE_COMMITS} changed after it was checked (line holds another commit)`, { commitNo: no });
  }
  return commit;
}

/**
 * HistorySource over the commits and snapshots of a checked archive. Commits are
 * read from commits.jsonl one at a time when asked for (openArchive), or served
 * from an array given to the constructor.
 */
export class ArchiveHistory implements HistorySource {
  readonly #manifest: HistoryManifest;
  readonly #commits: readonly RecordedCommit[] | CommitLines;
  readonly #snapshots = new Map<bigint, Snapshot>();

  constructor(world: WorldManifest, commits: readonly RecordedCommit[] | CommitLines, snapshots: Iterable<Snapshot>) {
    this.#manifest = { worldId: world.worldId, seed: world.seed, params: world.params };
    this.#commits = commits;
    for (const s of snapshots) this.#snapshots.set(BigInt(s.commitNo), s);
  }

  /** Add a snapshot read from a separate snapshot file (already bound to this world by the caller). */
  withSnapshot(snapshot: Snapshot): this {
    this.#snapshots.set(BigInt(snapshot.commitNo), snapshot);
    return this;
  }

  manifest(): HistoryManifest {
    return this.#manifest;
  }

  lastCommitNo(): bigint | null {
    const count = this.#commits instanceof CommitLines ? this.#commits.count : this.#commits.length;
    return count === 0 ? null : BigInt(count - 1);
  }

  commit(commitNo: bigint): RecordedCommit | undefined {
    const last = this.lastCommitNo();
    if (last === null || commitNo < 0n || commitNo > last) return undefined;
    const n = Number(commitNo);
    return this.#commits instanceof CommitLines ? commitOfLine(this.#commits.line(n), n) : this.#commits[n];
  }

  snapshotCommitNos(): readonly bigint[] {
    return [...this.#snapshots.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  snapshot(commitNo: bigint): Snapshot | undefined {
    return this.#snapshots.get(commitNo);
  }
}

export type OpenedArchive = {
  readonly path: string;
  readonly manifest: ArchiveManifest;
  readonly manifestDigest: string;
  /**
   * Every commit of the archive as one array, kept for compatibility. It is materialized on
   * access and then holds the whole history in memory: read `history.commit(n)` one at a time instead.
   */
  readonly commits: readonly RecordedCommit[];
  /** The restore point at the last commit. */
  readonly snapshot: Snapshot;
  readonly history: ArchiveHistory;
};

type CommitScan = {
  readonly length: number;
  readonly sha256: string;
  readonly lines: CommitLines;
  readonly first: RecordedCommit | undefined;
  readonly last: RecordedCommit | undefined;
  readonly rules: ReadonlySet<string>;
  /** Bytes after the last line feed (a truncated last line). */
  readonly tail: number;
  /** The first content error. Reported only once the file is known to be the one the manifest lists. */
  readonly error: ArchiveError | null;
};

/**
 * One pass over commits.jsonl: length and SHA-256 of the bytes, and for every line the
 * format, continuity, hash, chain linkage and delta digests. Only the first and the last
 * commit and the offset of each line are kept.
 */
function scanCommits(path: string, io: ArchiveIo): CommitScan {
  const hash = createHash('sha256');
  const offsets = new OffsetIndex();
  const rules = new Set<string>();
  let error: ArchiveError | null = null;
  let first: RecordedCommit | undefined;
  let last: RecordedCommit | undefined;
  let prevHash = ZERO_HASH;
  let i = 0;
  const fail = (check: string, msg: string, cause?: unknown): false => {
    error = new ArchiveError('CORRUPT_HISTORY', check, msg, cause);
    return false;
  };
  const onLine = (line: Buffer, offset: number): boolean => {
    const no = String(i);
    let value: CValue;
    try {
      value = parseStrict(line);
      if (canonicalize(value) !== line.toString('utf8')) throw new Error('not in canonical form');
    } catch (e) {
      return fail('commits', `line ${String(i + 1)} is not canonical C1 (${messageOf(e)})`, e);
    }
    let commit: RecordedCommit;
    try {
      commit = asRecordedCommit(value, i + 1);
    } catch (e) {
      if (!(e instanceof ArchiveError)) throw e;
      error = e;
      return false;
    }
    if (commit.record.commitNo !== no) return fail('continuity', `line ${String(i + 1)} holds commit ${show(commit.record.commitNo)}, expected commit ${no}`);
    let recomputed: string;
    let digests: string[];
    try {
      recomputed = commitHashOf(commit.prevHash, commit.record);
      digests = commit.deltas.map(deltaDigestOf);
    } catch (e) {
      return fail('chain', `commit ${no}: malformed record (${messageOf(e)})`, e);
    }
    // the commit's own hash first, then its link to the commit before: each is reported under its own name
    if (recomputed !== commit.hash) return fail('chain', `commit ${no}: hash does not match its record`);
    if (commit.prevHash !== prevHash) {
      return fail('linkage', i === 0 ? 'commit 0: prevHash of the genesis commit is not 64 zeros' : `commit ${no}: prevHash is not the hash of commit ${String(i - 1)}`);
    }
    if (canonicalize(digests) !== canonicalize(commit.record.deltas)) return fail('chain', `commit ${no}: deltas do not match their digests`);
    if (typeof commit.record.rules === 'string') rules.add(commit.record.rules);
    if (i === 0) first = commit;
    last = commit;
    prevHash = commit.hash;
    offsets.push(offset);
    i += 1;
    return true;
  };
  const scanned = scanLines(path, onLine, {
    chunkBytes: io.chunkBytes,
    onBytes: (chunk) => hash.update(chunk),
    onTooLong: (lineNo) => fail('commits', `line ${String(lineNo)} is longer than ${String(MAX_LINE_BYTES)} bytes`),
  });
  const end = i === 0 ? 0 : scanned.end;
  offsets.push(end);
  return {
    length: scanned.bytes,
    sha256: hash.digest('hex'),
    lines: new CommitLines(path, offsets, io.windowBytes),
    first,
    last,
    rules,
    tail: scanned.bytes - scanned.end,
    error,
  };
}

/** The interpreter set listed by bundle.json must be exactly the rules/interpreter files of the manifest. */
function checkInterpreterSet(bundle: Record<string, unknown>, manifest: ArchiveManifest): string | null {
  const interpreter = bundle['interpreter'];
  if (!isRecord(interpreter)) return `${ARCHIVE_BUNDLE} does not describe the interpreter set`;
  const keys = Object.keys(interpreter).sort(compareUtf8);
  if (canonicalize(keys) !== canonicalize(Object.hasOwn(interpreter, 'gitCommit') ? ['gitCommit', 'packages'] : ['packages'])) {
    return `the interpreter set of ${ARCHIVE_BUNDLE} has unknown or missing fields`;
  }
  if (Object.hasOwn(interpreter, 'gitCommit') && (typeof interpreter['gitCommit'] !== 'string' || !GIT_COMMIT_RE.test(interpreter['gitCommit']))) {
    return `the git commit id in ${ARCHIVE_BUNDLE} is malformed`;
  }
  const packages = interpreter['packages'];
  if (!Array.isArray(packages) || packages.length !== INTERPRETER_PACKAGES.length) return `${ARCHIVE_BUNDLE} does not list the interpreter packages`;
  const listed = new Map<string, string>();
  for (let p = 0; p < INTERPRETER_PACKAGES.length; p++) {
    const expected = INTERPRETER_PACKAGES[p];
    const pkg: unknown = packages[p];
    if (expected === undefined || !isRecord(pkg) || !hasExactKeys(pkg, ['name', 'files']) || pkg['name'] !== expected.name || !Array.isArray(pkg['files'])) {
      return `${ARCHIVE_BUNDLE} does not list the interpreter packages ${INTERPRETER_PACKAGES.map((x) => x.name).join(', ')}`;
    }
    for (const f of pkg['files'] as readonly unknown[]) {
      if (!isRecord(f) || !hasExactKeys(f, ['path', 'bytes', 'sha256']) || typeof f['path'] !== 'string') return `${ARCHIVE_BUNDLE} has a malformed interpreter file entry`;
      if (!f['path'].startsWith(`${ARCHIVE_INTERPRETER}/${expected.dir}/src/`) || listed.has(f['path'])) {
        return `${ARCHIVE_BUNDLE} lists ${f['path']} under ${expected.name}`;
      }
      listed.set(f['path'], canonicalize(f));
    }
  }
  const inManifest = manifest.files.filter((f) => f.path.startsWith(`${ARCHIVE_INTERPRETER}/`));
  if (inManifest.length !== listed.size || !inManifest.every((f) => listed.get(f.path) === canonicalize(f))) {
    return `the interpreter files of the archive are not exactly the ones ${ARCHIVE_BUNDLE} lists`;
  }
  return null;
}

function readArchive(archiveDir: string, manifestName: string, registry: RuleRegistry, expectWorldId: string | undefined, io: ArchiveIo): OpenedArchive {
  const root = resolve(archiveDir);
  const fail = (check: string, msg: string, cause?: unknown): never => {
    throw new ArchiveError('CORRUPT_HISTORY', check, msg, cause);
  };

  // --- published? ---
  const manifestPath = join(root, manifestName);
  if (!existsSync(manifestPath)) {
    return fail('published', `${root} has no ${ARCHIVE_MANIFEST}: it is not a completed archive`);
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifestDigest = sha256(manifestBytes);

  // --- the manifest is the one that was published ---
  const digestPath = join(root, ARCHIVE_MANIFEST_DIGEST);
  if (!existsSync(digestPath)) return fail('manifest-digest', `${ARCHIVE_MANIFEST_DIGEST} is missing`);
  if (readFileSync(digestPath, 'utf8') !== `${manifestDigest}  ${ARCHIVE_MANIFEST}\n`) {
    return fail('manifest-digest', `${ARCHIVE_MANIFEST} does not match ${ARCHIVE_MANIFEST_DIGEST}`);
  }
  const manifest = asArchiveManifest(parseC1File(manifestBytes, 'manifest', ARCHIVE_MANIFEST));
  const world = manifest.world;
  if (expectWorldId !== undefined && world.worldId !== expectWorldId) {
    throw new ArchiveError('NOT_AVAILABLE', 'world', 'the archive belongs to another world');
  }

  // --- file names, lengths, digests (commits.jsonl is checked line by line in the same pass) ---
  const expected = [...manifest.files.map((f) => f.path), ARCHIVE_MANIFEST_DIGEST, manifestName].sort(compareUtf8);
  const present = listFiles(root);
  if (canonicalize(present) !== canonicalize(expected)) {
    const extra = present.filter((p) => !expected.includes(p));
    const missing = expected.filter((p) => !present.includes(p));
    return fail('files', `the archive does not hold exactly the listed files (missing: ${missing.join(', ') || '-'}; unexpected: ${extra.join(', ') || '-'})`);
  }
  const snapshotPath = `snapshots/${manifest.lastCommitNo}.json`;
  const contents = new Map<string, Uint8Array>(); // only the small files that are read below
  let scan: CommitScan | null = null;
  for (const entry of manifest.files) {
    const path = join(root, entry.path);
    if (entry.path === ARCHIVE_COMMITS) {
      scan = scanCommits(path, io);
      if (String(scan.length) !== entry.bytes) return fail('length', `${entry.path} is ${String(scan.length)} bytes, the manifest says ${entry.bytes}`);
      if (scan.sha256 !== entry.sha256) return fail('digest', `${entry.path} does not match its SHA-256 in the manifest`);
      continue;
    }
    const size = statSync(path).size;
    if (String(size) !== entry.bytes) return fail('length', `${entry.path} is ${String(size)} bytes, the manifest says ${entry.bytes}`);
    if (entry.path === ARCHIVE_BUNDLE || entry.path === snapshotPath) {
      const bytes = readFileSync(path);
      if (sha256(bytes) !== entry.sha256) return fail('digest', `${entry.path} does not match its SHA-256 in the manifest`);
      contents.set(entry.path, bytes);
    } else if (hashFile(path, io.chunkBytes).sha256 !== entry.sha256) {
      return fail('digest', `${entry.path} does not match its SHA-256 in the manifest`);
    }
  }
  const need = (path: string): Uint8Array => contents.get(path) ?? fail('files', `${path} is not part of the archive`);

  // --- commits: format, continuity, hash, linkage (found during the scan) ---
  if (scan === null) return fail('files', `${ARCHIVE_COMMITS} is not part of the archive`);
  if (scan.error !== null) throw scan.error;
  if (scan.tail !== 0) return fail('commits', `${ARCHIVE_COMMITS} does not end with a line feed (truncated?)`);
  const { first, last } = scan;
  const count = scan.lines.count;
  if (first === undefined || last === undefined) return fail('continuity', 'the archive holds no commit');
  if (manifest.firstCommitNo !== '0' || manifest.lastCommitNo !== String(count - 1)) {
    return fail('continuity', `the manifest says commits ${manifest.firstCommitNo}..${manifest.lastCommitNo}, the history holds 0..${String(count - 1)}`);
  }
  if (last.hash !== manifest.logHead || last.record.stateRoot !== manifest.stateRoot || last.record.controlRoot !== manifest.controlRoot) {
    return fail('bounds', 'the last commit is not the head named by the manifest');
  }
  if (canonicalize([...scan.rules].sort(compareUtf8)) !== canonicalize(manifest.rulesDependencies)) {
    return fail('rules', 'rulesDependencies is not the set of rule bundles used by the history');
  }

  // --- world binding ---
  if (first.hash !== manifest.genesisHash || world.genesisHash !== manifest.genesisHash) {
    return fail('world', 'the history does not start at the genesis of the world named by the manifest');
  }
  const snapshotFile = asSnapshotFile(parseC1File(need(snapshotPath), 'snapshot', snapshotPath), snapshotPath);
  if (snapshotFile.worldId !== world.worldId || snapshotFile.lineageId !== world.lineageId || snapshotFile.genesisHash !== world.genesisHash) {
    return fail('world', 'the snapshot belongs to another world than the manifest');
  }
  if (snapshotFile.commitNo !== manifest.lastCommitNo || snapshotFile.head.logHead !== manifest.logHead) {
    return fail('snapshot', 'the snapshot does not stand on the last commit of the archive');
  }
  const head = snapshotFile.head;
  if (head.tick !== manifest.tick || head.lastDelta !== manifest.lastDelta || head.stateRoot !== manifest.stateRoot || head.controlRoot !== manifest.controlRoot) {
    return fail('snapshot', 'the snapshot head is not the head named by the manifest');
  }

  // --- rule bundle and interpreter set ---
  const bundle = parseC1File(need(ARCHIVE_BUNDLE), 'bundle', ARCHIVE_BUNDLE);
  if (!isRecord(bundle) || bundle['schema'] !== RULES_BUNDLE_SCHEMA) return fail('bundle', `${ARCHIVE_BUNDLE} is not a ${RULES_BUNDLE_SCHEMA}`);
  const gen = bundle['gen'];
  if (!isRecord(gen) || gen['digest'] !== world.gen || bundle['canon'] !== world.canon || bundle['rng'] !== world.rng) {
    return fail('bundle', `${ARCHIVE_BUNDLE} does not describe the generator, canon and rng of the world`);
  }
  const interpreterProblem = checkInterpreterSet(bundle, manifest);
  if (interpreterProblem !== null) return fail('bundle', interpreterProblem);

  // --- genesis regenerates from the manifest inputs; the tail snapshot stands on the last commit ---
  const snapshot: Snapshot = { commitNo: snapshotFile.commitNo, head: snapshotFile.head, state: snapshotFile.state, control: snapshotFile.control };
  const history = new ArchiveHistory(world, scan.lines, [snapshot]);
  try {
    replay(history, { atCommit: 0n });
  } catch (e) {
    return fail('genesis', messageOf(e), e);
  }
  try {
    replay(history, { fromSnapshot: BigInt(snapshot.commitNo), resume: true }); // roots, tick, rules and log head of the last commit
  } catch (e) {
    return fail('snapshot', messageOf(e), e);
  }

  // --- the rules needed to interpret the history ---
  for (const digest of manifest.rulesDependencies) {
    if (!registry.has(digest)) {
      throw new ArchiveError('UNSUPPORTED_VERSION', 'rules', `rule bundle ${digest} is needed by the history and is not available`);
    }
  }
  return {
    path: root,
    manifest,
    manifestDigest,
    get commits(): readonly RecordedCommit[] {
      const all: RecordedCommit[] = [];
      for (let n = 0n; n < BigInt(count); n++) {
        const c = history.commit(n);
        if (c !== undefined) all.push(c);
      }
      return all;
    },
    snapshot,
    history,
  };
}

/**
 * Open a published archive and check everything that can be checked without
 * building a database or evaluating a rule: publication, manifest digest, file
 * names, lengths and digests, commit format, continuity, hashes and chain
 * linkage, world binding, the rule bundle and interpreter set descriptions,
 * genesis regeneration, the tail snapshot against the last commit, and the
 * availability of the rule bundles. Throws ArchiveError naming the failed check.
 * The history is read line by line; commits are served one at a time.
 */
export function openArchive(archiveDir: string, options: Pick<ArchiveOptions, 'registry' | 'expectWorldId'> = {}): OpenedArchive {
  return openArchiveWith(archiveDir, options, DEFAULT_IO);
}

/** @internal openArchive with explicit buffer sizes (tests). */
export function openArchiveWith(archiveDir: string, options: Pick<ArchiveOptions, 'registry' | 'expectWorldId'>, io: Partial<ArchiveIo>): OpenedArchive {
  return readArchive(archiveDir, ARCHIVE_MANIFEST, options.registry ?? defaultRegistry(), options.expectWorldId, { ...DEFAULT_IO, ...io });
}

// ---------------------------------------------------------------------------
// writing an archive
// ---------------------------------------------------------------------------

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PACKAGES_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_LOCKFILE = join(REPOSITORY_ROOT, 'package-lock.json');

function runGitRevParse(dir: string): string {
  // GIT_CEILING_DIRECTORIES keeps git from answering for a repository that merely encloses the checkout
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
    windowsHide: true,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: [dirname(resolve(dir)), process.env['GIT_CEILING_DIRECTORIES'] ?? ''].filter((p) => p !== '').join(delimiter) },
  });
}

/**
 * @internal The commit id `git rev-parse HEAD` names for the checkout in `dir`, or null when
 * git is not installed, `dir` is not a git checkout, or the answer is not a commit id.
 */
export function gitHeadOf(dir: string, run: (dir: string) => string = runGitRevParse): string | null {
  let answer: string;
  try {
    answer = run(dir);
  } catch {
    return null;
  }
  const id = answer.trim();
  return GIT_COMMIT_RE.test(id) ? id : null;
}

let gitHeadCache: { readonly dir: string; readonly id: string | null } | null = null;

function checkoutCommit(): string | null {
  if (gitHeadCache?.dir !== REPOSITORY_ROOT) gitHeadCache = { dir: REPOSITORY_ROOT, id: gitHeadOf(REPOSITORY_ROOT) };
  return gitHeadCache.id;
}

/** Write commits.jsonl from a stream of commits, line by line, hashing what is written. */
function writeCommitLog(path: string, commits: Iterable<CommitBundle>, onCommit: (commit: CommitBundle) => void): { bytes: number; sha256: string; count: number } {
  mkdirSync(dirname(path), { recursive: true });
  const hash = createHash('sha256');
  const fd = openSync(path, 'wx');
  let bytes = 0;
  let count = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const flush = (): void => {
    if (pendingBytes === 0) return;
    writeAll(fd, pending.length === 1 && pending[0] !== undefined ? pending[0] : Buffer.concat(pending, pendingBytes));
    pending = [];
    pendingBytes = 0;
  };
  try {
    for (const c of commits) {
      if (c.record.commitNo !== String(count)) {
        throw new CorruptHistoryError(`commit ${String(count)}: missing from the source (the history has a gap)`, { commitNo: String(count) });
      }
      onCommit(c);
      const line = Buffer.from(`${canonicalize({ hash: c.hash, prevHash: c.prevHash, record: c.record, deltas: c.deltas })}\n`, 'utf8');
      hash.update(line);
      pending.push(line);
      pendingBytes += line.length;
      bytes += line.length;
      count += 1;
      if (pendingBytes >= DEFAULT_IO.chunkBytes) flush();
    }
    flush();
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { bytes, sha256: hash.digest('hex'), count };
}

/**
 * Write the full history since Genesis plus a restore point at the current
 * head of the world in `dir` into the new directory `outDir`.
 *
 * All world data comes from ONE read transaction; the history is streamed from
 * the database into commits.jsonl page by page. The interpreter set (sources of
 * @mw/canon, @mw/core, @mw/verify) is copied into rules/interpreter/. Files are
 * written and synced first; the manifest is written under a temporary name, the
 * whole archive is then read back and checked (including a replay of the
 * history from Genesis to the head), and only after that manifest.json is published.
 *
 * Refuses a target that is a file (StoreError TARGET_NOT_DIRECTORY) or exists
 * and is not empty (TARGET_NOT_EMPTY, also when another archive run claimed the
 * same directory first). On failure the directory is removed again if this run
 * created it, and emptied if it existed; nothing usable is left.
 */
export function writeArchive(dir: string, outDir: string, options: ArchiveOptions = {}): ArchiveResult {
  const out = resolve(outDir);
  if (targetState(out) === 'not-empty') {
    throw new StoreError('TARGET_NOT_EMPTY', `${out} exists and is not empty; a completed archive is never overwritten`);
  }
  const registry = options.registry ?? defaultRegistry();
  const tmpManifest = `${ARCHIVE_MANIFEST}.tmp`;
  const reader = openReader(dir, options.driver === undefined ? {} : { driver: options.driver });
  let created = false;
  let claimed = false;
  try {
    created = ensureDirectory(out);
    // claim the directory: the temporary manifest is created exclusively before anything else is written
    try {
      closeSync(openSync(join(out, tmpManifest), 'wx'));
      claimed = true;
    } catch (e) {
      if (fsCodeOf(e) === 'EEXIST') throw new StoreError('TARGET_NOT_EMPTY', `another archive is being written into ${out}`, e);
      throw e;
    }
    if (readdirSync(out).length !== 1) throw new StoreError('TARGET_NOT_EMPTY', `${out} filled up while the archive was being started`);

    const commitsPath = join(out, ARCHIVE_COMMITS);
    const taken = reader.withReadSnapshot((view) => {
      const world = view.readManifest();
      const state = view.loadState(); // rows verified against the head, in this same transaction
      const head = state.head();
      const rules = new Set<string>();
      const log = writeCommitLog(commitsPath, view.iterateCommits(0n, BigInt(head.commitNo)), (c) => rules.add(c.record.rules));
      if (String(log.count - 1) !== head.commitNo) {
        throw new CorruptHistoryError(`the log holds ${String(log.count)} commits, the head is commit ${head.commitNo}`, { commitNo: head.commitNo });
      }
      return { world, head, rules: [...rules].sort(compareUtf8), log, snapshot: snapshotFileOf(world, snapshotOf(state)) };
    });
    const { world, head } = taken;

    const snapshotPath = `snapshots/${head.commitNo}.json`;
    writeNew(join(out, snapshotPath), `${canonicalize(taken.snapshot)}\n`);

    const lockfile = options.lockfilePath ?? DEFAULT_LOCKFILE;
    let packageLock: { path: string; bytes: string; sha256: string } | null = null;
    if (existsSync(lockfile)) {
      const bytes = readFileSync(lockfile);
      writeNew(join(out, ARCHIVE_LOCKFILE), bytes);
      packageLock = { path: ARCHIVE_LOCKFILE, bytes: String(bytes.length), sha256: sha256(bytes) };
    }

    // the interpreter set: the sources the history is interpreted with, byte for byte
    const interpreterPackages = INTERPRETER_PACKAGES.map((pkg) => {
      const srcDir = join(PACKAGES_ROOT, pkg.dir, 'src');
      const files = listFiles(srcDir).map((rel): ArchiveFileEntry => {
        const bytes = readFileSync(join(srcDir, rel));
        const path = `${ARCHIVE_INTERPRETER}/${pkg.dir}/src/${rel}`;
        writeNew(join(out, path), bytes);
        return { path, bytes: String(bytes.length), sha256: sha256(bytes) };
      });
      return { name: pkg.name, files };
    });
    const gitCommit = checkoutCommit();

    const describe = (digest: string): { id: string | null; version: string | null; digest: string } => {
      if (!registry.has(digest)) return { id: null, version: null, digest };
      const r = registry.get(digest);
      return { id: r.id, version: r.version, digest };
    };
    const bundle = {
      schema: RULES_BUNDLE_SCHEMA,
      gen: world.gen === GEN_G1_DIGEST ? { id: 'g1', version: '2', digest: world.gen } : { id: null, version: null, digest: world.gen },
      rules: taken.rules.map(describe),
      canon: CANON_VERSION,
      rng: RNG_VERSION,
      engine: {
        abi: ENGINE_ABI,
        storeSchema: STORE_SCHEMA,
        archiveFormat: ARCHIVE_FORMAT,
        node: process.version,
        sqlite: reader.sqliteVersion,
        driver: reader.driver.name,
        unicode: runtimeUnicodeVersion(),
        platform: `${process.platform}-${process.arch}`,
      },
      packageLock,
      interpreter: { packages: interpreterPackages, ...(gitCommit === null ? {} : { gitCommit }) },
    };
    writeNew(join(out, ARCHIVE_BUNDLE), `${canonicalize(bundle)}\n`);

    const files: ArchiveFileEntry[] = listFiles(out)
      .filter((path) => path !== tmpManifest)
      .map((path) => {
        if (path === ARCHIVE_COMMITS) return { path, bytes: String(taken.log.bytes), sha256: taken.log.sha256 }; // hashed while written
        const bytes = readFileSync(join(out, path)); // what is actually on disk
        return { path, bytes: String(bytes.length), sha256: sha256(bytes) };
      });
    const manifest: ArchiveManifest = {
      schema: ARCHIVE_FORMAT,
      world,
      genesisHash: world.genesisHash,
      firstCommitNo: '0',
      lastCommitNo: head.commitNo,
      tick: head.tick,
      lastDelta: head.lastDelta,
      stateRoot: head.stateRoot,
      controlRoot: head.controlRoot,
      logHead: head.logHead,
      files,
      rulesDependencies: taken.rules,
    };
    const manifestBytes = Buffer.from(`${canonicalize(manifest)}\n`, 'utf8');
    const manifestDigest = sha256(manifestBytes);
    writeOver(join(out, tmpManifest), manifestBytes);
    writeNew(join(out, ARCHIVE_MANIFEST_DIGEST), `${manifestDigest}  ${ARCHIVE_MANIFEST}\n`);

    // check the finished generation as a reader would (every byte read back from disk), then prove it
    // reproduces the head it was taken at
    const reread = readArchive(out, tmpManifest, registry, undefined, DEFAULT_IO);
    const replayed = replay(reread.history, { resume: true });
    if (!sameHead(replayed.head, head)) {
      throw new ArchiveError('CORRUPT_HISTORY', 'verify', 'replaying the written history does not reproduce the head of the world');
    }
    renameSync(join(out, tmpManifest), join(out, ARCHIVE_MANIFEST)); // publication
    fsyncDirectory(out);
    return { path: out, manifestDigest, manifest };
  } catch (e) {
    try {
      if (claimed) {
        // this run owns the directory: remove what it wrote (the whole directory if it made it)
        if (created) rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        else for (const name of readdirSync(out)) rmSync(join(out, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } else if (created) {
        rmdirSync(out); // only if still empty: another run may own it now
      }
    } catch {
      // without manifest.json whatever is left is not an archive
    }
    if (e instanceof CorruptHistoryError) throw new ArchiveError('CORRUPT_HISTORY', 'source', e.message, e);
    throw e;
  } finally {
    reader.close();
  }
}

// ---------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------

/** Name of the database a restore builds in its staging directory: never `world.db`, so it never opens as a world. */
export const STAGING_DB = `${DB_FILE}.restoring`;
const STAGING_INFIX = '.restoring-';
const STAGING_SUFFIX_RE = /^[0-9]+-[0-9a-f]{8}$/;

function toBundle(commit: RecordedCommit): CommitBundle {
  return {
    record: commit.record,
    hash: commit.hash,
    prevHash: commit.prevHash,
    deltas: commit.deltas,
    stateChanges: netStateChanges(commit.deltas, commit.record.commitNo),
    controlChanges: commit.record.control,
  };
}

/**
 * Spec §10 recovery step 3: the whole history verified from Genesis — every commit
 * re-executed from its recorded input under the rules and compared with the record —
 * and ending exactly at the head the manifest names. Throws CorruptHistoryError
 * (with the first differing commit, table and key) or UnsupportedVersionError.
 */
function verifyArchive(archive: OpenedArchive, registry: RuleRegistry): void {
  const result = verify(archive.history, registry);
  if (!result.ok) {
    if (result.code === 'UNSUPPORTED_VERSION') throw new UnsupportedVersionError(result.digest);
    const m = result.mismatch;
    const field = m.field === null ? '' : ` (${m.field})`;
    throw new CorruptHistoryError(`verify: commit ${m.commitNo}${m.kind === null ? '' : ` [${m.kind}]`}: ${m.what}${field}: ${m.detail}`, {
      commitNo: m.commitNo,
      table: m.table,
      key: m.key,
    });
  }
  if (result.throughCommit !== archive.manifest.lastCommitNo || result.head.logHead !== archive.manifest.logHead) {
    throw new CorruptHistoryError('verify: the verified history does not end at the head named by the archive manifest', { commitNo: result.throughCommit });
  }
}

/**
 * @internal Build the database of a restore as `dbDir/world.db.restoring`: Genesis regenerated
 * from the manifest inputs, then every commit of `history` applied in lockstep to an
 * in-memory state with replay's per-commit checks (chain, digests, beforeHashes, table
 * domains, both roots, tick, rules) and to the rows on disk (beforeHashes checked against
 * the stored rows, one transaction per commit, no fsync per commit). Ends with the database
 * settled on disk, its head recomputed from its rows and equal to the replayed state, and
 * a clean integrity check. Returns that head.
 */
export function rebuildStaging(
  history: HistorySource,
  world: WorldManifest,
  dbDir: string,
  registry: RuleRegistry,
  options: { readonly driver?: SqlDriver; readonly fault?: FaultHook | null } = {},
): Head {
  const driverOption = options.driver === undefined ? {} : { driver: options.driver };
  const generated = genesis(makeEnv(world.seed, world.params, registry));
  createWorldFile(dbDir, STAGING_DB, world, generated.commit, generated.state, { ...driverOption, fault: null });
  const writer = openWriterFile(dbDir, STAGING_DB, { ...driverOption, fault: options.fault ?? null });
  let head: Head;
  try {
    writer.relaxDurability();
    let state = generated.state;
    const last = history.lastCommitNo() ?? 0n;
    for (let n = 1n; n <= last; n++) {
      const commit = history.commit(n);
      if (commit === undefined) throw new CorruptHistoryError(`commit ${n.toString()}: missing from the history`, { commitNo: n.toString() });
      state = applyCommit(state, asBundle(commit)); // replay's checks, commit by commit
      writer.commit(toBundle(commit)); // the same commit into the rows on disk
    }
    writer.settle();
    head = writer.loadState().head(); // both roots recomputed from the rebuilt rows
    if (!sameHead(head, state.head())) {
      throw new CorruptHistoryError('the rebuilt rows do not reproduce the replayed state', { commitNo: head.commitNo });
    }
    // spec §10 recovery step 3: database integrity and foreign keys
    const integrity = writer.integrity();
    const problems = [
      integrity.sqlite === 'ok' ? null : `integrity_check: ${integrity.sqlite}`,
      ...(['foreignKeyViolations', 'orphanDeltas', 'commitColumnMismatches', 'deltaColumnMismatches'] as const).map((k) =>
        integrity[k] === 0n ? null : `${k}: ${integrity[k].toString()}`,
      ),
    ].filter((p) => p !== null);
    if (problems.length > 0) throw new CorruptHistoryError(`the rebuilt database fails its integrity check (${problems.join('; ')})`);
  } finally {
    writer.close();
  }
  const dbPath = join(dbDir, STAGING_DB);
  const wal = `${dbPath}-wal`;
  if (existsSync(wal)) {
    if (statSync(wal).size !== 0) throw new StoreError('COMMIT_FAILED', `${wal} was not checkpointed; the restore did not publish`);
    rmSync(wal, { force: true });
  }
  rmSync(`${dbPath}-shm`, { force: true });
  fsyncFile(dbPath);
  return head;
}

/** The writer lock file of a directory and the rollback journal SQLite keeps next to it while the lock is held. */
const LOCK_FILES: ReadonlySet<string> = new Set([LOCK_FILE, `${LOCK_FILE}-journal`]);

/** Entries of a directory other than its writer lock files. */
function entriesBesidesLock(dir: string): string[] {
  return readdirSync(dir).filter((n) => !LOCK_FILES.has(n));
}

/** A restore target must be missing, empty, or hold nothing but a (free) writer lock file. */
function checkRestoreTarget(into: string): void {
  if (targetState(into) !== 'not-empty') return;
  if (entriesBesidesLock(into).length === 0) return;
  throw new StoreError('TARGET_NOT_EMPTY', `${into} exists and is not empty; restore only writes into an empty directory`);
}

/**
 * Remove staging directories of earlier restores into the same target that died
 * (killed, crashed): `<target>.restoring-<pid>-<hex>`. A live restore holds the writer
 * lock of its staging directory for its whole run, so a directory whose lock can be
 * taken is stale. Best effort: what cannot be removed now is left for the next run.
 */
function sweepStaleStaging(into: string, driver: SqlDriver): void {
  const parent = dirname(into);
  const prefix = `${basename(into)}${STAGING_INFIX}`;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !STAGING_SUFFIX_RE.test(name.slice(prefix.length))) continue;
    const path = join(parent, name);
    try {
      if (!statSync(path).isDirectory() || !existsSync(join(path, LOCK_FILE))) continue; // one being set up right now
      const probe = WriterLock.acquire(path, driver); // fails while a live restore holds it
      probe.release();
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // in use, or not removable now
    }
  }
}

/** A fresh staging directory next to the target, held by its writer lock until the restore ends. */
function createStaging(into: string, driver: SqlDriver): { readonly dir: string; readonly guard: WriterLock } {
  for (let attempt = 0; ; attempt++) {
    const dir = `${into}${STAGING_INFIX}${String(process.pid)}-${randomBytes(4).toString('hex')}`;
    mkdirSync(dir);
    try {
      return { dir, guard: WriterLock.acquire(dir, driver) };
    } catch (e) {
      // a concurrent sweep may have taken the directory between mkdir and the lock: start over
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // left for the next sweep
      }
      if (attempt >= 2) throw e;
    }
  }
}

/**
 * Publish the staged database as `<into>/world.db`. Under the writer lock of the target
 * (which every creator of a world takes), the target must hold nothing else; the staged
 * file is then renamed into place in one step. A target that is locked or filled up is
 * TARGET_NOT_EMPTY and left exactly as it is.
 */
function publishStaged(stagedDb: string, into: string, driver: SqlDriver): void {
  const created = ensureDirectory(into);
  const lockPath = join(into, LOCK_FILE);
  const hadLockFile = existsSync(lockPath);
  let lock: WriterLock;
  try {
    lock = WriterLock.acquire(into, driver);
  } catch (e) {
    if (e instanceof StoreError && e.code === 'WRITER_LOCKED') {
      throw new StoreError('TARGET_NOT_EMPTY', `${into} is being written by another process; the restore did not publish`, e);
    }
    throw e;
  }
  try {
    const others = entriesBesidesLock(into);
    if (others.length > 0) {
      throw new StoreError('TARGET_NOT_EMPTY', `${into} filled up while the restore was running (${others.join(', ')}); the restore did not publish`);
    }
    renameSync(stagedDb, join(into, DB_FILE));
    fsyncDirectory(into);
  } catch (e) {
    lock.release();
    try {
      // leave a lost race exactly as the winner left it; otherwise undo what this run added
      if (entriesBesidesLock(into).length === 0) {
        if (!hadLockFile) for (const name of LOCK_FILES) rmSync(join(into, name), { force: true });
        if (created) rmdirSync(into);
      }
    } catch {
      // best effort
    }
    throw e;
  }
  lock.release();
}

/**
 * Rebuild a world database from a published archive into `intoDir`, which must
 * not exist or must be empty.
 *
 * 1. The target is checked (TARGET_NOT_DIRECTORY / TARGET_NOT_EMPTY) and the archive
 *    is fully checked (`openArchive`).
 * 2. The whole history is VERIFIED from Genesis (every commit re-executed under the
 *    rules and compared with the record) before anything is built: a history that the
 *    rules would not have produced is CorruptHistoryError (CORRUPT_HISTORY, exit 4),
 *    however consistent its files, roots and hashes are (spec §10 recovery step 3).
 * 3. The database is built in a staging directory `<into>.restoring-<pid>-<hex>` under
 *    the name world.db.restoring — never openable as a world — commit by commit with
 *    replay's checks, then settled, re-read and integrity-checked; the final head must
 *    equal the archive manifest and the tail snapshot. Stale staging directories of
 *    dead restores into the same target are swept first.
 * 4. Publication is the last step: under the target's writer lock, world.db.restoring
 *    is renamed to `<into>/world.db`. A target that filled up meanwhile (a lost race)
 *    is TARGET_NOT_EMPTY. On any failure the staging directory is removed and no world
 *    exists at the target.
 *
 * The restored world keeps its worldId and lineageId: it is a backup
 * generation of the same world, not a new one.
 */
export function restoreArchive(archiveDir: string, intoDir: string, options: ArchiveOptions = {}): RestoreResult {
  const into = resolve(intoDir);
  checkRestoreTarget(into);
  const registry = options.registry ?? defaultRegistry();
  const driver = options.driver ?? betterSqlite3Driver;
  const archive = readArchive(archiveDir, ARCHIVE_MANIFEST, registry, options.expectWorldId, DEFAULT_IO);
  verifyArchive(archive, registry);

  ensureDirectory(dirname(into));
  sweepStaleStaging(into, driver);
  const staging = createStaging(into, driver);
  try {
    let head: Head;
    try {
      head = rebuildStaging(archive.history, archive.manifest.world, join(staging.dir, 'db'), registry, { driver, fault: options.fault ?? null });
    } catch (e) {
      // the history verified, so a commit that does not fit the rows built so far means the archive changed meanwhile
      if (e instanceof CorruptHistoryError || e instanceof InvariantError) throw new ArchiveError('CORRUPT_HISTORY', 'rebuild', e.message, e);
      throw e;
    }
    const m = archive.manifest;
    if (
      head.commitNo !== m.lastCommitNo ||
      head.tick !== m.tick ||
      head.lastDelta !== m.lastDelta ||
      head.stateRoot !== m.stateRoot ||
      head.controlRoot !== m.controlRoot ||
      head.logHead !== m.logHead ||
      !sameHead(head, archive.snapshot.head)
    ) {
      throw new ArchiveError('CORRUPT_HISTORY', 'head', 'the rebuilt world does not end at the head named by the archive');
    }
    publishStaged(join(staging.dir, 'db', STAGING_DB), into, driver);
    const world = m.world;
    return {
      path: into,
      worldId: world.worldId,
      lineageId: world.lineageId,
      manifestDigest: archive.manifestDigest,
      commits: (BigInt(m.lastCommitNo) + 1n).toString(),
      head,
    };
  } finally {
    staging.guard.release();
    try {
      rmSync(staging.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // never openable as a world; the next restore into this target sweeps it
    }
  }
}
