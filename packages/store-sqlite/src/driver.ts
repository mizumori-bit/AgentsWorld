// The thin SQL adapter boundary (architecture §1, §4). Everything in this
// package and in @mw/engine talks to SQLite through these interfaces; only
// ./better-sqlite3-driver.ts imports the actual driver. A `node:sqlite`
// implementation of the same interfaces is compared later (AC-17).

/**
 * Values that cross the adapter. Contract: every INTEGER is read as a bigint
 * (never a JS number) and written from a bigint; TEXT is a string.
 */
export type SqlValue = null | bigint | string | Uint8Array;
export type SqlRow = { readonly [column: string]: SqlValue };

export type TxMode = 'deferred' | 'immediate' | 'exclusive';

export interface SqlStatement {
  /** Execute a statement that returns no rows. */
  run(...params: readonly SqlValue[]): { readonly changes: bigint };
  /** First row, or undefined. */
  get(...params: readonly SqlValue[]): SqlRow | undefined;
  all(...params: readonly SqlValue[]): SqlRow[];
  /** Lazy row cursor. The connection may run other read statements meanwhile, but no writes. */
  iterate(...params: readonly SqlValue[]): IterableIterator<SqlRow>;
}

export interface SqlConnection {
  readonly isOpen: boolean;
  readonly inTransaction: boolean;
  /** Run one or more statements without parameters (DDL, PRAGMA). */
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  begin(mode: TxMode): void;
  commit(): void;
  rollback(): void;
  /** Online backup of the whole database into a new file (SQLite backup API). */
  backup(destinationPath: string): Promise<void>;
  /** Idempotent. */
  close(): void;
}

export type SqlOpenOptions = {
  readonly readOnly: boolean;
  /** Refuse to create a missing file. */
  readonly mustExist: boolean;
  /** How long a statement waits on a lock held by another connection before failing with SQLITE_BUSY. */
  readonly busyTimeoutMs: number;
};

export interface SqlDriver {
  /** Short identifier of the implementation, for diagnostics ("better-sqlite3", "node:sqlite"). */
  readonly name: string;
  open(path: string, options: SqlOpenOptions): SqlConnection;
  /**
   * The SQLite result code name of an error thrown through this driver
   * ("SQLITE_BUSY", "SQLITE_FULL", "SQLITE_CONSTRAINT_PRIMARYKEY", …), or null
   * when the error did not come from SQLite.
   */
  errorCode(error: unknown): string | null;
}

/** True for SQLITE_BUSY and its extended codes. */
export function isBusy(driver: SqlDriver, error: unknown): boolean {
  const code = driver.errorCode(error);
  return code !== null && (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_') || code === 'SQLITE_LOCKED');
}

/** True for a constraint violation (primary key, unique, foreign key, check). */
export function isConstraint(driver: SqlDriver, error: unknown): boolean {
  const code = driver.errorCode(error);
  return code !== null && (code === 'SQLITE_CONSTRAINT' || code.startsWith('SQLITE_CONSTRAINT_'));
}
