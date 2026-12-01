import type { Key, TableName } from './types.ts';

/** History, roots or a before-image do not match (profile §9: CORRUPT_HISTORY). */
export class CorruptHistoryError extends Error {
  readonly code = 'CORRUPT_HISTORY';
  readonly commitNo: string | null;
  readonly table: TableName | null;
  readonly key: Key | null;

  constructor(
    message: string,
    where: { commitNo?: string | null; table?: TableName | null; key?: Key | null } = {},
  ) {
    super(message);
    this.name = 'CorruptHistoryError';
    this.commitNo = where.commitNo ?? null;
    this.table = where.table ?? null;
    this.key = where.key ?? null;
  }
}

/**
 * A rules digest that is not in the registry, or a generator digest this build
 * does not implement (profile §9, §13.3: UNSUPPORTED_VERSION).
 */
export class UnsupportedVersionError extends Error {
  readonly code = 'UNSUPPORTED_VERSION';
  readonly digest: string;

  constructor(digest: string, message: string = `no rule implementation registered for rules digest ${digest}`) {
    super(message);
    this.name = 'UnsupportedVersionError';
    this.digest = digest;
  }
}

/** Invalid Parameters / seed, or an Env that does not belong to the given state. */
export class InvalidParamsError extends Error {
  readonly code = 'INVALID_PARAMS';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidParamsError';
  }
}

/** A broken internal invariant: a bug in this package or a state built outside the transitions. */
export class InvariantError extends Error {
  readonly code = 'INVARIANT';

  constructor(message: string) {
    super(message);
    this.name = 'InvariantError';
  }
}
