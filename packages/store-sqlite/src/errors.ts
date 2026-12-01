/**
 * Storage-level failures that are not history corruption. Corruption is always
 * reported with CorruptHistoryError from @mw/core (public code CORRUPT_HISTORY).
 *
 *  NO_WORLD            the directory holds no world database (never created implicitly)
 *  WORLD_EXISTS        createWorld on a directory that already holds a world
 *  WRITER_LOCKED       another writer holds the world's writer lock
 *  UNSUPPORTED_SQLITE  the SQLite library is older than MIN_SQLITE_VERSION
 *  UNSUPPORTED_STORE   the physical schema version is not the one this code writes
 *  INVALID_MANIFEST    a world manifest that is not a valid world-manifest-v1
 *  UNSUPPORTED_WORLD   a world manifest made under another implementation profile (a generator
 *                      digest or Parameters schema this build does not implement, e.g. profile v1):
 *                      public code UNSUPPORTED_VERSION, not corruption (profile v2 §13.3)
 *  INVALID_GENESIS     createWorld arguments that do not describe one consistent genesis
 *  STALE_HEAD          a commit that does not follow the stored head (nothing was written)
 *  COMMIT_FAILED       the transaction failed or its outcome could not be confirmed
 *  BAD_FAULT_SPEC      an unparsable MW_FAULT value
 *  CLOSED              use after close
 *  TARGET_NOT_EMPTY    a restore or archive target exists and is not empty, including a target
 *                      that filled up while the operation ran (it lost a race); nothing was written there
 *  TARGET_NOT_DIRECTORY a world, restore or archive path that is a file (or lies below one)
 *  STALE_SIDE_FILES    createWorld where world.db is absent but world.db-wal / -shm / -journal
 *                      are present: an old WAL must never be replayed onto a new database
 */
export type StoreErrorCode =
  | 'NO_WORLD'
  | 'WORLD_EXISTS'
  | 'WRITER_LOCKED'
  | 'UNSUPPORTED_SQLITE'
  | 'UNSUPPORTED_STORE'
  | 'INVALID_MANIFEST'
  | 'UNSUPPORTED_WORLD'
  | 'INVALID_GENESIS'
  | 'STALE_HEAD'
  | 'COMMIT_FAILED'
  | 'BAD_FAULT_SPEC'
  | 'CLOSED'
  | 'TARGET_NOT_EMPTY'
  | 'TARGET_NOT_DIRECTORY'
  | 'STALE_SIDE_FILES';

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'StoreError';
    this.code = code;
  }
}

/**
 * A snapshot or archive that cannot be used, or a target that cannot be written.
 * `code` is the public code to report (profile §9): CORRUPT_HISTORY for a
 * failed integrity check, UNSUPPORTED_VERSION for an unknown format or rule
 * bundle, INVALID_DECLARATION for a bad request (e.g. a non-empty target),
 * NOT_AVAILABLE for material that belongs to another world.
 * `check` names the check that failed.
 */
export class ArchiveError extends Error {
  readonly code: 'CORRUPT_HISTORY' | 'UNSUPPORTED_VERSION' | 'INVALID_DECLARATION' | 'NOT_AVAILABLE';
  readonly check: string;

  constructor(code: ArchiveError['code'], check: string, message: string, cause?: unknown) {
    super(`${check}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = 'ArchiveError';
    this.code = code;
    this.check = check;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The Node.js error code of a file-system error ("ENOENT", "EEXIST", ...), or null. */
export function fsCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^E[A-Z]+$/.test(code) ? code : null;
}
