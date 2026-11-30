// Minimal ambient typing of the part of better-sqlite3 (13.x) that the adapter
// in ./better-sqlite3-driver.ts uses. Nothing else in the repository imports
// better-sqlite3, so the surface is kept to exactly what is called.
declare module 'better-sqlite3' {
  interface RunResult {
    readonly changes: number;
    readonly lastInsertRowid: number | bigint;
  }

  interface Statement {
    run(...params: unknown[]): RunResult;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    iterate(...params: unknown[]): IterableIterator<unknown>;
  }

  interface Options {
    readonly?: boolean;
    fileMustExist?: boolean;
    /** Busy timeout in milliseconds (default 5000). */
    timeout?: number;
  }

  class Database {
    constructor(filename: string, options?: Options);
    readonly open: boolean;
    readonly inTransaction: boolean;
    prepare(sql: string): Statement;
    exec(sql: string): this;
    backup(destination: string): Promise<{ totalPages: number; remainingPages: number }>;
    defaultSafeIntegers(toggle?: boolean): this;
    close(): this;
  }

  export default Database;
}
