// Test tools for damaging archives on purpose. They know the on-disk layout
// only (architecture §4.4), not the code that writes it.
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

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

export function readManifestJson(dir: string): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, any>;
}

/** Write manifest.json (C1 + LF) and bring manifest.sha256 in line with it. */
export function writeManifestJson(dir: string, manifest: unknown, options: { sidecar?: boolean } = {}): void {
  const bytes = Buffer.from(`${c1(manifest)}\n`, 'utf8');
  writeFileSync(join(dir, 'manifest.json'), bytes);
  if (options.sidecar !== false) writeFileSync(join(dir, 'manifest.sha256'), `${sha256(bytes)}  manifest.json\n`);
}

/**
 * Make a tampered archive self-consistent again at the file level: recompute
 * the length and digest of every listed file and the manifest's own check
 * value. What remains wrong afterwards can only be caught by the checks on the
 * content (continuity, hash chain, world binding, genesis, snapshot, head).
 */
export function reseal(dir: string, patch: (manifest: Record<string, any>) => void = () => undefined): void {
  const manifest = readManifestJson(dir);
  manifest['files'] = archiveFiles(dir)
    .filter((p) => p !== 'manifest.json' && p !== 'manifest.sha256')
    .map((path) => {
      const bytes = readFileSync(join(dir, path));
      return { path, bytes: String(bytes.length), sha256: sha256(bytes) };
    });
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
  return readFileSync(join(dir, 'history/commits.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, any>);
}

export function writeCommitLines(dir: string, commits: readonly unknown[]): void {
  writeFileSync(join(dir, 'history/commits.jsonl'), commits.map((c) => `${c1(c)}\n`).join(''));
}
