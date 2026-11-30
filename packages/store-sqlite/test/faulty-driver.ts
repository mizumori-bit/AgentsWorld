// A SqlDriver wrapper that fails on demand, to simulate disk-full / I/O errors
// raised by the driver itself (AC-09). It only knows the adapter interface.
import { betterSqlite3Driver } from '../src/index.ts';
import type { SqlConnection, SqlDriver, SqlOpenOptions, SqlStatement, SqlValue, TxMode } from '../src/index.ts';

export class InjectedSqlError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'InjectedSqlError';
    this.code = code;
  }
}

export type FaultPlan = {
  /**
   * Called for every COMMIT of a write transaction (BEGIN IMMEDIATE) on world.db.
   * 'before': throw SQLITE_FULL instead of committing (the transaction stays open, as after a failed COMMIT).
   * 'after' : commit, then throw SQLITE_IOERR (the commit is durable but unconfirmed).
   */
  onCommit?: () => 'before' | 'after' | null;
  /** Called for every statement run on a writing connection; return true to throw SQLITE_IOERR instead of running it. */
  onRun?: (sql: string, params: readonly SqlValue[]) => boolean;
  /** Called for every BEGIN on a writing connection; return true to throw SQLITE_BUSY. */
  onBegin?: (mode: TxMode) => boolean;
  /** Called after a successful COMMIT (e.g. to advance a fake clock: "the commit took this long"). */
  afterCommit?: () => void;
};

class FaultyStatement implements SqlStatement {
  readonly #inner: SqlStatement;
  readonly #sql: string;
  readonly #plan: FaultPlan;

  constructor(inner: SqlStatement, sql: string, plan: FaultPlan) {
    this.#inner = inner;
    this.#sql = sql;
    this.#plan = plan;
  }

  run(...params: readonly SqlValue[]): { readonly changes: bigint } {
    if (this.#plan.onRun?.(this.#sql, params) === true) throw new InjectedSqlError('SQLITE_IOERR_WRITE', 'injected: disk I/O error');
    return this.#inner.run(...params);
  }

  get(...params: readonly SqlValue[]): ReturnType<SqlStatement['get']> {
    return this.#inner.get(...params);
  }

  all(...params: readonly SqlValue[]): ReturnType<SqlStatement['all']> {
    return this.#inner.all(...params);
  }

  iterate(...params: readonly SqlValue[]): ReturnType<SqlStatement['iterate']> {
    return this.#inner.iterate(...params);
  }
}

class FaultyConnection implements SqlConnection {
  readonly #inner: SqlConnection;
  readonly #plan: FaultPlan;
  #writing = false;

  constructor(inner: SqlConnection, plan: FaultPlan) {
    this.#inner = inner;
    this.#plan = plan;
  }

  get isOpen(): boolean {
    return this.#inner.isOpen;
  }

  get inTransaction(): boolean {
    return this.#inner.inTransaction;
  }

  exec(sql: string): void {
    this.#inner.exec(sql);
  }

  prepare(sql: string): SqlStatement {
    return new FaultyStatement(this.#inner.prepare(sql), sql, this.#plan);
  }

  begin(mode: TxMode): void {
    if (this.#plan.onBegin?.(mode) === true) throw new InjectedSqlError('SQLITE_BUSY', 'injected: database is locked');
    this.#inner.begin(mode);
    this.#writing = mode !== 'deferred';
  }

  commit(): void {
    // read snapshots (BEGIN DEFERRED) are not write transactions: never fail those
    const writing = this.#writing;
    const verdict = writing ? (this.#plan.onCommit?.() ?? null) : null;
    if (verdict === 'before') throw new InjectedSqlError('SQLITE_FULL', 'injected: database or disk is full');
    this.#inner.commit();
    this.#writing = false;
    if (writing) this.#plan.afterCommit?.();
    if (verdict === 'after') throw new InjectedSqlError('SQLITE_IOERR_FSYNC', 'injected: disk I/O error after commit');
  }

  rollback(): void {
    this.#inner.rollback();
    this.#writing = false;
  }

  backup(destinationPath: string): Promise<void> {
    return this.#inner.backup(destinationPath);
  }

  close(): void {
    this.#inner.close();
  }
}

/** Wrap a driver so that connections opened for writing on `world.db` follow `plan`. The lock file is left alone. */
export function faultyDriver(plan: FaultPlan, inner: SqlDriver = betterSqlite3Driver): SqlDriver {
  return {
    name: `faulty(${inner.name})`,
    open(path: string, options: SqlOpenOptions): SqlConnection {
      const conn = inner.open(path, options);
      return options.readOnly || !path.endsWith('world.db') ? conn : new FaultyConnection(conn, plan);
    },
    errorCode(error: unknown): string | null {
      return error instanceof InjectedSqlError ? error.code : inner.errorCode(error);
    },
  };
}
