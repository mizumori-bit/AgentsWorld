// Directories that are about to receive a world, a restore or an archive.
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs';
import { StoreError, fsCodeOf, messageOf } from './errors.ts';

/** What is at a target path. Throws TARGET_NOT_DIRECTORY for a file (or a path below a file). */
export function targetState(path: string): 'missing' | 'empty' | 'not-empty' {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(path).isDirectory();
  } catch (e) {
    const code = fsCodeOf(e);
    if (code === 'ENOENT') return 'missing';
    if (code === 'ENOTDIR') throw new StoreError('TARGET_NOT_DIRECTORY', `${path} lies below a file`, e);
    throw e;
  }
  if (!isDirectory) throw new StoreError('TARGET_NOT_DIRECTORY', `${path} is a file, not a directory`);
  return readdirSync(path).length === 0 ? 'empty' : 'not-empty';
}

/**
 * Create `path` (and its parents) as a directory if it is missing. Returns true
 * when this call created `path` itself. A file in the way is TARGET_NOT_DIRECTORY.
 */
export function ensureDirectory(path: string): boolean {
  if (targetState(path) !== 'missing') return false;
  try {
    return mkdirSync(path, { recursive: true }) !== undefined;
  } catch (e) {
    const code = fsCodeOf(e);
    if (code === 'ENOTDIR') throw new StoreError('TARGET_NOT_DIRECTORY', `${path} lies below a file`, e);
    if (code === 'EEXIST') {
      targetState(path); // a file that appeared meanwhile is reported as such; a directory is fine
      return false;
    }
    throw new StoreError('TARGET_NOT_DIRECTORY', `cannot create the directory ${path} (${messageOf(e)})`, e);
  }
}

/** Force a directory entry change (create / rename) to disk where the platform allows it. */
export function fsyncDirectory(dir: string): void {
  if (process.platform === 'win32') return; // directories cannot be opened for fsync on Windows
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best effort: not every file system supports fsync on a directory
  }
}

/** Force a file's contents to disk. */
export function fsyncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
