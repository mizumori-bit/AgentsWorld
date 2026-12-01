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

/** Where world generation was refused (phase1-rules-m1 §2, §8). */
export type GenesisStage = 'params' | 'settlements';

/** Invalid Parameters / seed, or an Env that does not belong to the given state. */
export class InvalidParamsError extends Error {
  readonly code = 'INVALID_PARAMS';
  /**
   * "params": the Parameters or the seed are invalid (or do not belong to the
   * state); "settlements": generator g2 could not place every settlement for
   * this seed (phase1-rules-m1 §3.3).
   */
  readonly stage: GenesisStage;

  constructor(message: string, stage: GenesisStage = 'params') {
    super(message);
    this.name = 'InvalidParamsError';
    this.stage = stage;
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
