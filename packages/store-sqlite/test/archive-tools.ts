// Test tools for damaging archives on purpose. They know the on-disk layout
// only (architecture §4.4), not the code that writes it. Compressed files of
// arch-v1.2 are read with the standard gunzip of node:zlib (a blocked gzip file is
// an ordinary multi-member gzip file) and written back in the blocked form the
// reader requires.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { gzipBlocks } from '../src/gzip-blocks.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Path of the history inside an arch-v1.2 archive. */
export const COMMITS = 'history/commits.jsonl.gz';
/** Path of the restore point at commit n inside an arch-v1.2 archive. */
export const SNAPSHOT = (n: number | string): string => `snapshots/${String(n)}.json.gz`;

/** C1 text of a JSON value that holds no numbers (sorted keys, no whitespace). */
function c1(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(c1).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${c1(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function copyArchive(from: string, to: string): string {
  cpSync(from, to, { recursive: true });
  return to;
}

export function archiveFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix === '' ? name : `${prefix}/${name}`;
    if (statSync(join(dir, name)).isDirectory()) out.push(...archiveFiles(join(dir, name), rel));
    else out.push(rel);
  }
  return out.sort();
}

/** The content of an archive file: decompressed when it is a `.gz` file. */
export function readArchiveFile(dir: string, rel: string): Buffer {
  const bytes = readFileSync(join(dir, rel));
  return rel.endsWith('.gz') ? gunzipSync(bytes) : bytes;
}

/** Write an archive file's content: as a blocked gzip file when it is a `.gz` file. */
export function writeArchiveFile(dir: string, rel: string, content: string | Uint8Array): void {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  writeFileSync(join(dir, rel), rel.endsWith('.gz') ? gzipBlocks(bytes) : bytes);
}

/** The history path of the archive in `dir`, whichever format it has. */
export function commitsPathOf(dir: string): string {
  return existsSync(join(dir, COMMITS)) ? COMMITS : 'history/commits.jsonl';
}

/** The snapshot path at commit n of the archive in `dir`, whichever format it has. */
export function snapshotPathOf(dir: string, n: number | string): string {
  return existsSync(join(dir, SNAPSHOT(n))) ? SNAPSHOT(n) : `snapshots/${String(n)}.json`;
}

export function readManifestJson(dir: string): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, any>;
}

/** Write manifest.json (C1 + LF) and bring manifest.sha256 in line with it. */
export function writeManifestJson(dir: string, manifest: unknown, options: { sidecar?: boolean } = {}): void {
  const bytes = Buffer.from(`${c1(manifest)}\n`, 'utf8');
  writeFileSync(join(dir, 'manifest.json'), bytes);
  if (options.sidecar !== false) writeFileSync(join(dir, 'manifest.sha256'), `${sha256(bytes)}  manifest.json\n`);
}

/** A manifest file entry for the file as it is on disk (with its content digest when it is compressed). */
export function fileEntry(dir: string, path: string): Record<string, unknown> {
  const bytes = readFileSync(join(dir, path));
  const entry: Record<string, unknown> = { path, bytes: String(bytes.length), sha256: sha256(bytes) };
  if (path.endsWith('.gz')) {
    const content = gunzipSync(bytes);
    entry['content'] = { bytes: String(content.length), sha256: sha256(content) };
  }
  return entry;
}

/**
 * Make a tampered archive self-consistent again at the file level: recompute
 * the length and digest of every listed file (and of the content of compressed
 * files) and the manifest's own check value. What remains wrong afterwards can
 * only be caught by the checks on the content (continuity, hash chain, world
 * binding, genesis, snapshot, head).
 */
export function reseal(dir: string, patch: (manifest: Record<string, any>) => void = () => undefined): void {
  const manifest = readManifestJson(dir);
  manifest['files'] = archiveFiles(dir)
    .filter((p) => p !== 'manifest.json' && p !== 'manifest.sha256')
    .map((path) => fileEntry(dir, path));
  patch(manifest);
  writeManifestJson(dir, manifest);
}

/** Flip one bit of one byte of a file. */
export function flipByte(path: string, offset: number): void {
  const bytes = readFileSync(path);
  const at = offset < 0 ? bytes.length + offset : offset;
  bytes[at] = bytes[at]! ^ 0x01;
  writeFileSync(path, bytes);
}

export function readCommitLines(dir: string): Record<string, any>[] {
  return readArchiveFile(dir, commitsPathOf(dir))
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, any>);
}

export function writeCommitLines(dir: string, commits: readonly unknown[]): void {
  writeArchiveFile(dir, commitsPathOf(dir), commits.map((c) => `${c1(c)}\n`).join(''));
}

/** The restore point at commit n of the archive in `dir`, parsed. */
export function readSnapshotJson(dir: string, n: number | string): Record<string, any> {
  return JSON.parse(readArchiveFile(dir, snapshotPathOf(dir, n)).toString('utf8')) as Record<string, any>;
}

/** Replace the restore point at commit n (C1 + LF) in the archive's own format. */
export function writeSnapshotJson(dir: string, n: number | string, snapshot: unknown): void {
  writeArchiveFile(dir, snapshotPathOf(dir, n), `${c1(snapshot)}\n`);
}

/**
 * Turn an arch-v1.2 archive into the arch-v1.1 form of the same generation: the history and
 * the snapshot decompressed under their old names, the manifest's format and file list
 * rewritten (no content digests), everything re-sealed. The content is untouched.
 */
export function toArchiveV11(dir: string): void {
  for (const path of archiveFiles(dir).filter((p) => p.endsWith('.gz'))) {
    writeFileSync(join(dir, path.slice(0, -3)), readArchiveFile(dir, path));
    rmSync(join(dir, path));
  }
  reseal(dir, (m) => {
    m['schema'] = 'arch-v1.1';
  });
}
