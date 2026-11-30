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
 *  INVALID_GENESIS     createWorld arguments that do not describe one consistent genesis
 *  STALE_HEAD          a commit that does not follow the stored head (nothing was written)
 *  COMMIT_FAILED       the transaction failed or its outcome could not be confirmed
 *  BAD_FAULT_SPEC      an unparsable MW_FAULT value
 *  CLOSED              use after close
 */
export type StoreErrorCode =
  | 'NO_WORLD'
  | 'WORLD_EXISTS'
  | 'WRITER_LOCKED'
  | 'UNSUPPORTED_SQLITE'
  | 'UNSUPPORTED_STORE'
  | 'INVALID_MANIFEST'
  | 'INVALID_GENESIS'
  | 'STALE_HEAD'
  | 'COMMIT_FAILED'
  | 'BAD_FAULT_SPEC'
  | 'CLOSED';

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
