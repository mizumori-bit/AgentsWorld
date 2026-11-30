// Snapshot files, archives (arch-v1.1, directory form) and restore (architecture §4.4, spec §10).
//
//   <C>/manifest.json            published last (written under a temporary name, checked, renamed)
//   <C>/manifest.sha256          SHA-256 of manifest.json: the independent check value of the generation
//   <C>/rules/bundle.json        generator / rules / canon / rng descriptors and digests, engine versions
//   <C>/rules/package-lock.json  byte copy of the lockfile the engine was installed from (when available)
//   <C>/history/commits.jsonl    one commit per line: {"hash","prevHash","record","deltas"} in C1, LF-terminated
//   <C>/snapshots/<commitNo>.json  restore point at the last commit
//
// An archive directory without manifest.json is unpublished and is never read.
// World attribution lives in the manifest (spec §13.3); a snapshot file also
// names its world, because two worlds generated from the same inputs have the
// same rows, roots and commit hashes and could otherwise not be told apart.
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, compareUtf8, isHex64, isIntString, parseStrict } from '@mw/canon';
import type { CValue } from '@mw/canon';
import {
  CANON_VERSION,
  CorruptHistoryError,
  GEN_G1_DIGEST,
  InvariantError,
  RNG_VERSION,
  ZERO_HASH,
  commitHashOf,
  defaultRegistry,
  deltaDigestOf,
  genesis,
  makeEnv,
} from '@mw/core';
import type { CommitBundle, Head, RuleRegistry } from '@mw/core';
import { replay, restoreSnapshot, snapshotOf } from '@mw/verify';
import type { HistoryManifest, HistorySource, RecordedCommit, Snapshot } from '@mw/verify';
import type { SqlDriver } from './driver.ts';
import { ArchiveError, messageOf } from './errors.ts';
import { ARCHIVE_FORMAT, ENGINE_ABI, validateManifest } from './manifest.ts';
import type { WorldManifest } from './manifest.ts';
import { STORE_SCHEMA } from './schema.ts';
import { createWorld, netStateChanges, openReader, openWriter, runtimeUnicodeVersion } from './store.ts';

export const SNAPSHOT_SCHEMA = 'mw-snapshot-v1';
export const RULES_BUNDLE_SCHEMA = 'rules-bundle-v1';
export const ARCHIVE_MANIFEST = 'manifest.json';
export const ARCHIVE_MANIFEST_DIGEST = 'manifest.sha256';
export const ARCHIVE_COMMITS = 'history/commits.jsonl';
export const ARCHIVE_BUNDLE = 'rules/bundle.json';
export const ARCHIVE_LOCKFILE = 'rules/package-lock.json';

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
  /** Used to describe the rule bundles of the history (writeArchive) and to require them (restore). Default: r1 only. */
  readonly registry?: RuleRegistry;
  /** Lockfile to copy into the archive. Default: the repository's package-lock.json, when it exists. */
  readonly lockfilePath?: string;
  /** When given, an archive of any other world is refused with NOT_AVAILABLE (openArchive, restoreArchive). */
  readonly expectWorldId?: string;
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

/** Write a new file and force it to disk. Fails if the file exists. */
function writeNew(path: string, data: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'wx');
  try {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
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

function isEmptyOrMissing(dir: string): boolean {
  if (!existsSync(dir)) return true;
  return statSync(dir).isDirectory() && readdirSync(dir).length === 0;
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
const FILE_PATH_RE = /^(history\/commits\.jsonl|rules\/bundle\.json|rules\/package-lock\.json|snapshots\/(0|[1-9][0-9]*)\.json)$/;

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

/** HistorySource over the commits and snapshots of a checked archive. */
export class ArchiveHistory implements HistorySource {
  readonly #manifest: HistoryManifest;
  readonly #commits: readonly RecordedCommit[];
  readonly #snapshots = new Map<bigint, Snapshot>();

  constructor(world: WorldManifest, commits: readonly RecordedCommit[], snapshots: Iterable<Snapshot>) {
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
    return this.#commits.length === 0 ? null : BigInt(this.#commits.length - 1);
  }

  commit(commitNo: bigint): RecordedCommit | undefined {
    return commitNo < 0n || commitNo >= BigInt(this.#commits.length) ? undefined : this.#commits[Number(commitNo)];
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
  readonly commits: readonly RecordedCommit[];
  /** The restore point at the last commit. */
  readonly snapshot: Snapshot;
  readonly history: ArchiveHistory;
};

function readArchive(archiveDir: string, manifestName: string, registry: RuleRegistry, expectWorldId?: string): OpenedArchive {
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

  // --- file names, lengths, digests ---
  const expected = [...manifest.files.map((f) => f.path), ARCHIVE_MANIFEST_DIGEST, manifestName].sort(compareUtf8);
  const present = listFiles(root);
  if (canonicalize(present) !== canonicalize(expected)) {
    const extra = present.filter((p) => !expected.includes(p));
    const missing = expected.filter((p) => !present.includes(p));
    return fail('files', `the archive does not hold exactly the listed files (missing: ${missing.join(', ') || '-'}; unexpected: ${extra.join(', ') || '-'})`);
  }
  const contents = new Map<string, Uint8Array>();
  for (const entry of manifest.files) {
    const bytes = readFileSync(join(root, entry.path));
    if (String(bytes.length) !== entry.bytes) return fail('length', `${entry.path} is ${String(bytes.length)} bytes, the manifest says ${entry.bytes}`);
    if (sha256(bytes) !== entry.sha256) return fail('digest', `${entry.path} does not match its SHA-256 in the manifest`);
    contents.set(entry.path, bytes);
  }
  const need = (path: string): Uint8Array => contents.get(path) ?? fail('files', `${path} is not part of the archive`);

  // --- commits: format, continuity, hash chain ---
  const commitText = Buffer.from(need(ARCHIVE_COMMITS)).toString('utf8');
  if (commitText !== '' && !commitText.endsWith('\n')) return fail('commits', `${ARCHIVE_COMMITS} does not end with a line feed (truncated?)`);
  const lines = commitText === '' ? [] : commitText.slice(0, -1).split('\n');
  const commits: RecordedCommit[] = [];
  const rulesSeen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    let value: CValue;
    try {
      value = parseStrict(line);
      if (canonicalize(value) !== line) throw new Error('not in canonical form');
    } catch (e) {
      return fail('commits', `line ${String(i + 1)} is not canonical C1 (${messageOf(e)})`, e);
    }
    const commit = asRecordedCommit(value, i + 1);
    if (commit.record.commitNo !== String(i)) {
      return fail('continuity', `line ${String(i + 1)} holds commit ${show(commit.record.commitNo)}, expected commit ${String(i)}`);
    }
    const prev = i === 0 ? ZERO_HASH : (commits[i - 1]?.hash ?? '');
    if (commit.prevHash !== prev) return fail('chain', `commit ${String(i)}: prevHash is not the hash of commit ${String(i - 1)}`);
    let hash: string;
    let digests: string[];
    try {
      hash = commitHashOf(commit.prevHash, commit.record);
      digests = commit.deltas.map(deltaDigestOf);
    } catch (e) {
      return fail('chain', `commit ${String(i)}: malformed record (${messageOf(e)})`, e);
    }
    if (hash !== commit.hash) return fail('chain', `commit ${String(i)}: hash does not match its record`);
    if (canonicalize(digests) !== canonicalize(commit.record.deltas)) return fail('chain', `commit ${String(i)}: deltas do not match their digests`);
    if (typeof commit.record.rules === 'string') rulesSeen.add(commit.record.rules);
    commits.push(commit);
  }
  const first = commits[0];
  const last = commits.at(-1);
  if (first === undefined || last === undefined) return fail('continuity', 'the archive holds no commit');
  if (manifest.firstCommitNo !== '0' || manifest.lastCommitNo !== String(commits.length - 1)) {
    return fail('continuity', `the manifest says commits ${manifest.firstCommitNo}..${manifest.lastCommitNo}, the history holds 0..${String(commits.length - 1)}`);
  }
  if (last.hash !== manifest.logHead || last.record.stateRoot !== manifest.stateRoot || last.record.controlRoot !== manifest.controlRoot) {
    return fail('bounds', 'the last commit is not the head named by the manifest');
  }
  if (canonicalize([...rulesSeen].sort(compareUtf8)) !== canonicalize(manifest.rulesDependencies)) {
    return fail('rules', 'rulesDependencies is not the set of rule bundles used by the history');
  }

  // --- world binding ---
  if (first.hash !== manifest.genesisHash || world.genesisHash !== manifest.genesisHash) {
    return fail('world', 'the history does not start at the genesis of the world named by the manifest');
  }
  const snapshotPath = `snapshots/${manifest.lastCommitNo}.json`;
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

  // --- rule bundle description ---
  const bundle = parseC1File(need(ARCHIVE_BUNDLE), 'bundle', ARCHIVE_BUNDLE);
  if (!isRecord(bundle) || bundle['schema'] !== RULES_BUNDLE_SCHEMA) return fail('bundle', `${ARCHIVE_BUNDLE} is not a ${RULES_BUNDLE_SCHEMA}`);
  const gen = bundle['gen'];
  if (!isRecord(gen) || gen['digest'] !== world.gen || bundle['canon'] !== world.canon || bundle['rng'] !== world.rng) {
    return fail('bundle', `${ARCHIVE_BUNDLE} does not describe the generator, canon and rng of the world`);
  }

  // --- genesis regenerates from the manifest inputs; the tail snapshot agrees with its commit ---
  const snapshot: Snapshot = { commitNo: snapshotFile.commitNo, head: snapshotFile.head, state: snapshotFile.state, control: snapshotFile.control };
  const history = new ArchiveHistory(world, commits, [snapshot]);
  try {
    replay(history, { atCommit: 0n });
  } catch (e) {
    return fail('genesis', messageOf(e), e);
  }
  try {
    replay(history, { fromSnapshot: BigInt(snapshot.commitNo), resume: true });
  } catch (e) {
    return fail('snapshot', messageOf(e), e);
  }

  // --- the rules needed to interpret the history ---
  for (const digest of manifest.rulesDependencies) {
    if (!registry.has(digest)) {
      throw new ArchiveError('UNSUPPORTED_VERSION', 'rules', `rule bundle ${digest} is needed by the history and is not available`);
    }
  }
  return { path: root, manifest, manifestDigest, commits, snapshot, history };
}

/**
 * Open a published archive and check everything that can be checked without
 * building a database: publication, manifest digest, file names, lengths and
 * digests, commit format, continuity and hash chain, world binding, genesis
 * regeneration, the tail snapshot, and the availability of the rule bundles.
 * Throws ArchiveError naming the failed check.
 */
export function openArchive(archiveDir: string, options: Pick<ArchiveOptions, 'registry' | 'expectWorldId'> = {}): OpenedArchive {
  return readArchive(archiveDir, ARCHIVE_MANIFEST, options.registry ?? defaultRegistry(), options.expectWorldId);
}

// ---------------------------------------------------------------------------
// writing an archive
// ---------------------------------------------------------------------------

const DEFAULT_LOCKFILE = fileURLToPath(new URL('../../../package-lock.json', import.meta.url));

/**
 * Write the full history since Genesis plus a restore point at the current
 * head of the world in `dir` into the new directory `outDir`.
 *
 * All world data comes from ONE read transaction. Files are written and
 * synced first; the manifest is written under a temporary name, the whole
 * archive is then read back and checked (including a replay of the history
 * from Genesis to the head), and only after that manifest.json is published.
 * Refuses a target that exists and is not empty. On failure nothing usable is left.
 */
export function writeArchive(dir: string, outDir: string, options: ArchiveOptions = {}): ArchiveResult {
  const out = resolve(outDir);
  if (!isEmptyOrMissing(out)) {
    throw new ArchiveError('INVALID_DECLARATION', 'target', `${out} exists and is not empty; a completed archive is never overwritten`);
  }
  const registry = options.registry ?? defaultRegistry();
  const existed = existsSync(out);
  const tmpManifest = `${ARCHIVE_MANIFEST}.tmp`;
  const reader = openReader(dir, options.driver === undefined ? {} : { driver: options.driver });
  try {
    mkdirSync(out, { recursive: true });
    const taken = reader.withReadSnapshot((view) => {
      const world = view.readManifest();
      const state = view.loadState(); // rows verified against the head, in this same transaction
      const head = state.head();
      const rules = new Set<string>();
      const lines: string[] = [];
      for (const c of view.iterateCommits(0n, BigInt(head.commitNo))) {
        rules.add(c.record.rules);
        lines.push(canonicalize({ hash: c.hash, prevHash: c.prevHash, record: c.record, deltas: c.deltas }));
      }
      return { world, head, rules: [...rules].sort(compareUtf8), lines, snapshot: snapshotFileOf(world, snapshotOf(state)) };
    });
    const { world, head } = taken;

    writeNew(join(out, ARCHIVE_COMMITS), taken.lines.map((l) => `${l}\n`).join(''));
    const snapshotPath = `snapshots/${head.commitNo}.json`;
    writeNew(join(out, snapshotPath), `${canonicalize(taken.snapshot)}\n`);

    const lockfile = options.lockfilePath ?? DEFAULT_LOCKFILE;
    let packageLock: { path: string; bytes: string; sha256: string } | null = null;
    if (existsSync(lockfile)) {
      const bytes = readFileSync(lockfile);
      writeNew(join(out, ARCHIVE_LOCKFILE), bytes);
      packageLock = { path: ARCHIVE_LOCKFILE, bytes: String(bytes.length), sha256: sha256(bytes) };
    }
    const describe = (digest: string): { id: string | null; version: string | null; digest: string } => {
      if (!registry.has(digest)) return { id: null, version: null, digest };
      const r = registry.get(digest);
      return { id: r.id, version: r.version, digest };
    };
    const bundle = {
      schema: RULES_BUNDLE_SCHEMA,
      gen: world.gen === GEN_G1_DIGEST ? { id: 'g1', version: '1', digest: world.gen } : { id: null, version: null, digest: world.gen },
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
    };
    writeNew(join(out, ARCHIVE_BUNDLE), `${canonicalize(bundle)}\n`);

    const files: ArchiveFileEntry[] = listFiles(out).map((path) => {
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
    writeNew(join(out, tmpManifest), manifestBytes);
    writeNew(join(out, ARCHIVE_MANIFEST_DIGEST), `${manifestDigest}  ${ARCHIVE_MANIFEST}\n`);

    // check the finished generation as a reader would, then prove it reproduces the head it was taken at
    const reread = readArchive(out, tmpManifest, registry);
    const replayed = replay(reread.history, { resume: true });
    if (!sameHead(replayed.head, head)) {
      throw new ArchiveError('CORRUPT_HISTORY', 'verify', 'replaying the written history does not reproduce the head of the world');
    }
    renameSync(join(out, tmpManifest), join(out, ARCHIVE_MANIFEST)); // publication
    return { path: out, manifestDigest, manifest };
  } catch (e) {
    try {
      if (existed) for (const name of readdirSync(out)) rmSync(join(out, name), { recursive: true, force: true });
      else rmSync(out, { recursive: true, force: true });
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

function toBundle(commit: RecordedCommit): CommitBundle {
  return {
    record: commit.record,
    hash: commit.hash,
    prevHash: commit.prevHash,
    deltas: commit.deltas,
    stateChanges: netStateChanges(commit.deltas),
    controlChanges: commit.record.control,
  };
}

/**
 * Rebuild a world database from a published archive into `intoDir`, which
 * must not exist or must be empty.
 *
 * The archive is fully checked first (`openArchive`). The database is then
 * built in a staging directory next to the target: Genesis is regenerated by
 * @mw/core from the manifest inputs and every archived commit is committed in
 * order (each one checked against the rows it claims to change). The final
 * head must equal the archive manifest and the tail snapshot. Only then does
 * the staging directory take the target's name; on any failure it is removed
 * and no world exists at the target.
 *
 * The restored world keeps its worldId and lineageId: it is a backup
 * generation of the same world, not a new one.
 */
export function restoreArchive(archiveDir: string, intoDir: string, options: ArchiveOptions = {}): RestoreResult {
  const into = resolve(intoDir);
  if (!isEmptyOrMissing(into)) {
    throw new ArchiveError('INVALID_DECLARATION', 'target', `${into} exists and is not empty; restore only writes into an empty directory`);
  }
  const registry = options.registry ?? defaultRegistry();
  const archive = readArchive(archiveDir, ARCHIVE_MANIFEST, registry, options.expectWorldId);
  const world = archive.manifest.world;
  const driverOption = options.driver === undefined ? {} : { driver: options.driver };

  const staging = `${into}.restoring-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
  try {
    const generated = genesis(makeEnv(world.seed, world.params, registry));
    createWorld(staging, world, generated.commit, generated.state, { ...driverOption, fault: null });
    const writer = openWriter(staging, { ...driverOption, fault: null });
    let head: Head;
    try {
      for (const commit of archive.commits.slice(1)) writer.commit(toBundle(commit));
      head = writer.loadState().head(); // roots recomputed from the rebuilt rows
    } finally {
      writer.close();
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
    if (existsSync(into)) rmdirSync(into); // empty, checked above; fails if something appeared meanwhile
    renameSync(staging, into);
    return {
      path: into,
      worldId: world.worldId,
      lineageId: world.lineageId,
      manifestDigest: archive.manifestDigest,
      commits: String(archive.commits.length),
      head,
    };
  } catch (e) {
    rmSync(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    // a commit that does not fit the rows built so far is a broken history; anything else (I/O, locks) is reported as it is
    if (e instanceof CorruptHistoryError || e instanceof InvariantError) {
      throw new ArchiveError('CORRUPT_HISTORY', 'rebuild', e.message, e);
    }
    throw e;
  }
}
