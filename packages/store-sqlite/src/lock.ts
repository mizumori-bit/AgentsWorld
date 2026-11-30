// Writer exclusivity (architecture §4.2).
import { join } from 'node:path';
import { isBusy } from './driver.ts';
import type { SqlConnection, SqlDriver } from './driver.ts';
import { StoreError, messageOf } from './errors.ts';

export const LOCK_FILE = 'writer.lock';

/**
 * Locks held by this process. A connection object that becomes unreachable is
 * finalized by the garbage collector, which closes the handle and silently
 * drops the OS lock (observed within milliseconds on Node 22 / Windows). The
 * registry pins every held lock until release(), so the lock lives exactly as
 * long as the writer says — or until the process dies.
 */
const HELD = new Set<WriterLock>();

/**
 * The single-writer lock of a world directory: a sidecar SQLite database
 * `writer.lock` (rollback-journal mode) on which the holder keeps an open
 * `BEGIN EXCLUSIVE` transaction. The underlying OS file lock disappears with
 * the process, so a killed writer leaves no stale lock. A second acquisition —
 * from the same process or another one — fails immediately with WRITER_LOCKED.
 */
export class WriterLock {
  readonly path: string;
  #conn: SqlConnection | null;

  private constructor(path: string, conn: SqlConnection) {
    this.path = path;
    this.#conn = conn;
  }

  static acquire(dir: string, driver: SqlDriver): WriterLock {
    const path = join(dir, LOCK_FILE);
    let conn: SqlConnection;
    try {
      conn = driver.open(path, { readOnly: false, mustExist: false, busyTimeoutMs: 0 });
    } catch (e) {
      throw new StoreError('WRITER_LOCKED', `cannot open the writer lock at ${path}: ${messageOf(e)}`, e);
    }
    try {
      // WAL would let BEGIN EXCLUSIVE coexist with readers; the lock file must stay in rollback mode.
      conn.exec('PRAGMA journal_mode = DELETE');
      conn.begin('exclusive');
    } catch (e) {
      conn.close();
      if (isBusy(driver, e)) {
        throw new StoreError('WRITER_LOCKED', `another writer holds ${path}`, e);
      }
      throw new StoreError('WRITER_LOCKED', `cannot take the writer lock at ${path}: ${messageOf(e)}`, e);
    }
    const lock = new WriterLock(path, conn);
    HELD.add(lock);
    return lock;
  }

  get held(): boolean {
    return this.#conn !== null && this.#conn.inTransaction;
  }

  /** Idempotent. */
  release(): void {
    const conn = this.#conn;
    if (conn === null) return;
    this.#conn = null;
    HELD.delete(this);
    try {
      if (conn.inTransaction) conn.rollback();
    } finally {
      conn.close();
    }
  }
}
