// The only file that imports better-sqlite3 (architecture §1).
import Database from 'better-sqlite3';
import type { SqlConnection, SqlDriver, SqlOpenOptions, SqlRow, SqlStatement, SqlValue, TxMode } from './driver.ts';

type NativeStatement = ReturnType<Database['prepare']>;

const BEGIN_SQL: { readonly [M in TxMode]: string } = {
  deferred: 'BEGIN DEFERRED',
  immediate: 'BEGIN IMMEDIATE',
  exclusive: 'BEGIN EXCLUSIVE',
};

function asRow(v: unknown): SqlRow {
  // safe integers are on for the whole connection, so INTEGER arrives as bigint
  return v as SqlRow;
}

class Statement implements SqlStatement {
  readonly #native: NativeStatement;

  constructor(native: NativeStatement) {
    this.#native = native;
  }

  run(...params: readonly SqlValue[]): { readonly changes: bigint } {
    return { changes: BigInt(this.#native.run(...params).changes) };
  }

  get(...params: readonly SqlValue[]): SqlRow | undefined {
    const row = this.#native.get(...params);
    return row === undefined ? undefined : asRow(row);
  }

  all(...params: readonly SqlValue[]): SqlRow[] {
    return this.#native.all(...params).map(asRow);
  }

  *iterate(...params: readonly SqlValue[]): IterableIterator<SqlRow> {
    for (const row of this.#native.iterate(...params)) yield asRow(row);
  }
}

class Connection implements SqlConnection {
  readonly #db: Database;

  constructor(path: string, options: SqlOpenOptions) {
    this.#db = new Database(path, {
      readonly: options.readOnly,
      fileMustExist: options.mustExist,
      timeout: options.busyTimeoutMs,
    });
    this.#db.defaultSafeIntegers(true);
  }

  get isOpen(): boolean {
    return this.#db.open;
  }

  get inTransaction(): boolean {
    return this.#db.open && this.#db.inTransaction;
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  prepare(sql: string): SqlStatement {
    return new Statement(this.#db.prepare(sql));
  }

  begin(mode: TxMode): void {
    this.#db.exec(BEGIN_SQL[mode]);
  }

  commit(): void {
    this.#db.exec('COMMIT');
  }

  rollback(): void {
    this.#db.exec('ROLLBACK');
  }

  async backup(destinationPath: string): Promise<void> {
    await this.#db.backup(destinationPath);
  }

  close(): void {
    if (this.#db.open) this.#db.close();
  }
}

/** better-sqlite3 13.x (bundled SQLite 3.54.x) behind the SqlDriver interface. */
export const betterSqlite3Driver: SqlDriver = {
  name: 'better-sqlite3',
  open(path: string, options: SqlOpenOptions): SqlConnection {
    return new Connection(path, options);
  },
  errorCode(error: unknown): string | null {
    if (typeof error !== 'object' || error === null) return null;
    const code: unknown = (error as { code?: unknown }).code;
    return typeof code === 'string' && code.startsWith('SQLITE_') ? code : null;
  },
};
