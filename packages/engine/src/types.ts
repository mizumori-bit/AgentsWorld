// Request and response shapes of the world-engine service. Every response is a
// plain JSON object with `code` and `retryable` (architecture §7, profile §9).
import {
  CorruptHistoryError,
  InvalidParamsError,
  UnsupportedVersionError,
} from '@mw/core';
import type { Head, Receipt } from '@mw/core';
import { ArchiveError, StoreError } from '@mw/store-sqlite';

export type AcceptRequest = {
  readonly worldId: string;
  /** Attached by the trusted entrance; never taken from the body. */
  readonly principalId: string;
  /** The command exactly as received. Bytes are never re-serialized before core sees them. */
  readonly rawBody: Uint8Array | string;
};

export type Unavailable = { readonly code: 'UNAVAILABLE'; readonly retryable: true };
export type NotAvailable = { readonly code: 'NOT_AVAILABLE'; readonly retryable: false };
export type WorldClosed = { readonly code: 'WORLD_CLOSED'; readonly retryable: false };
export type Fatal = { readonly code: 'CORRUPT_HISTORY' | 'UNSUPPORTED_VERSION'; readonly retryable: false };

/**
 * The receipt shape handed to principals (architecture §7, ruling on public
 * receipts): profile §8.3 without `deltaSeqs` (world-wide delta sequence
 * numbers would let a principal watch everybody else's activity) and with the
 * count `deltaCount` instead (null for a cancel, like `deltaSeqs` was).
 * `acceptSeq` and `orderId` stay in Phase 0. `inspect` shows the full rows.
 */
export type PublicReceipt = Omit<Receipt, 'deltaSeqs'> & { readonly deltaCount: string | null };

export function publicReceipt(receipt: Receipt): PublicReceipt {
  return {
    principalId: receipt.principalId,
    key: receipt.key,
    kind: receipt.kind,
    payloadDigest: receipt.payloadDigest,
    acceptSeq: receipt.acceptSeq,
    eligibleTick: receipt.eligibleTick,
    status: receipt.status,
    reason: receipt.reason,
    resultTick: receipt.resultTick,
    orderId: receipt.orderId,
    pc: receipt.pc,
    stageCount: receipt.stageCount,
    deltaCount: receipt.deltaSeqs === null ? null : String(receipt.deltaSeqs.length),
    outcome: receipt.outcome,
  };
}

export type AcceptResponse =
  | { readonly code: 'ACCEPTED' | 'DUPLICATE'; readonly retryable: false; readonly receipt: PublicReceipt }
  | { readonly code: 'INVALID_DECLARATION'; readonly retryable: false; readonly detail: string }
  | { readonly code: 'KEY_REUSED'; readonly retryable: false }
  | { readonly code: 'BUSY'; readonly retryable: true; readonly retryAfterTick: string }
  | NotAvailable
  | Unavailable
  | WorldClosed
  | Fatal;

export type TickResponse =
  | { readonly code: 'TICKED'; readonly retryable: false; readonly head: Head }
  | NotAvailable
  | Unavailable
  | WorldClosed
  | Fatal;

/**
 * Ticks have no idempotency key (architecture §7): a caller that loses this
 * answer must re-read the head, never retry. Every answer therefore says where
 * the world stood before and after the call. `ticks` is the number of ticks
 * committed by this call, also when it stopped early.
 */
export type StepProgress = { readonly ticks: string; readonly tickBefore: string; readonly tickAfter: string };

export type StepResponse =
  | ({ readonly code: 'TICKED'; readonly retryable: false; readonly head: Head } & StepProgress)
  | ((NotAvailable | Unavailable | WorldClosed | Fatal) & StepProgress);

/** Rejections of the admin transitions of profile §11 (nothing is recorded). */
export type AdminRejection<C extends string> = { readonly code: C; readonly retryable: false; readonly detail: string };

export type SwitchRulesResponse =
  | { readonly code: 'RULES_SWITCHED'; readonly retryable: false; readonly head: Head }
  | AdminRejection<'INVALID_DECLARATION' | 'UNSUPPORTED_VERSION' | 'NO_CHANGE' | 'NOT_QUIESCENT'>
  | NotAvailable
  | Unavailable
  | WorldClosed
  | Fatal;

export type AdoptResponse =
  | { readonly code: 'ADOPTED'; readonly retryable: false; readonly head: Head }
  | AdminRejection<'INVALID_DECLARATION' | 'NOT_AVAILABLE' | 'DECISION_MISMATCH' | 'DUPLICATE' | 'NOT_ADOPTABLE' | 'EXPIRED'>
  | NotAvailable
  | Unavailable
  | WorldClosed
  | Fatal;

export type RunnerMetrics = {
  /** Pulses that produced a committed tick. */
  readonly ticks: number;
  /** Pulses whose tick did not commit (UNAVAILABLE, WORLD_CLOSED, …). */
  readonly failedPulses: number;
  /** Ticks that finished after the following pulse was due: the period was re-armed and the missed pulses dropped. */
  readonly overruns: number;
  /** Pulses dropped by re-arming (never executed as a catch-up burst). */
  readonly skippedPulses: number;
  readonly lastLagMs: number;
  readonly maxLagMs: number;
  /** True once the runner stopped pulsing after repeated commit failures or a fatal code. */
  readonly halted: boolean;
};

export type StatusResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly worldId: string;
      readonly head: Head;
      readonly running: boolean;
      readonly intervalMs: number | null;
      readonly queueLength: number;
      /** Season gate currently closed (manifest.season.endsAt reached). */
      readonly closed: boolean;
      readonly accepts: number;
      readonly commitFailures: number;
      readonly runner: RunnerMetrics | null;
      /** Unicode version recorded when the world was created vs. the running one (decides NFC). */
      readonly unicode: { readonly recorded: string | null; readonly runtime: string };
      readonly sqlite: { readonly driver: string; readonly version: string };
    }
  | NotAvailable;

export const UNAVAILABLE: Unavailable = Object.freeze({ code: 'UNAVAILABLE', retryable: true });
export const NOT_AVAILABLE: NotAvailable = Object.freeze({ code: 'NOT_AVAILABLE', retryable: false });
export const WORLD_CLOSED: WorldClosed = Object.freeze({ code: 'WORLD_CLOSED', retryable: false });

export type EngineErrorCode =
  | 'INVALID_DECLARATION'
  | 'NOT_AVAILABLE'
  | 'UNAVAILABLE'
  | 'CORRUPT_HISTORY'
  | 'UNSUPPORTED_VERSION';

/**
 * Thrown by operations that cannot return a response object (opening or
 * creating a world). `code` is a public code of profile §9; `reason` names the
 * internal cause for operators (e.g. WRITER_LOCKED, NO_WORLD, WORLD_EXISTS).
 */
export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly retryable: boolean;
  readonly reason: string;

  constructor(code: EngineErrorCode, reason: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'EngineError';
    this.code = code;
    this.retryable = code === 'UNAVAILABLE';
    this.reason = reason;
  }
}

/** Map any failure of the storage or core layers to the public code it must be reported with. */
export function toEngineError(error: unknown): EngineError {
  if (error instanceof EngineError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CorruptHistoryError) return new EngineError('CORRUPT_HISTORY', 'CORRUPT_HISTORY', message, error);
  if (error instanceof UnsupportedVersionError) {
    return new EngineError('UNSUPPORTED_VERSION', 'UNSUPPORTED_RULES', message, error);
  }
  if (error instanceof InvalidParamsError) return new EngineError('INVALID_DECLARATION', 'INVALID_PARAMS', message, error);
  if (error instanceof ArchiveError) return new EngineError(error.code, `ARCHIVE_${error.check.toUpperCase().replaceAll('-', '_')}`, message, error);
  if (error instanceof StoreError) {
    switch (error.code) {
      case 'NO_WORLD':
        return new EngineError('NOT_AVAILABLE', error.code, message, error);
      case 'WORLD_EXISTS':
      case 'INVALID_MANIFEST':
      case 'INVALID_GENESIS':
      case 'BAD_FAULT_SPEC':
        return new EngineError('INVALID_DECLARATION', error.code, message, error);
      case 'UNSUPPORTED_SQLITE':
      case 'UNSUPPORTED_STORE':
        return new EngineError('UNSUPPORTED_VERSION', error.code, message, error);
      case 'WRITER_LOCKED':
      case 'STALE_HEAD':
      case 'COMMIT_FAILED':
      case 'CLOSED':
        return new EngineError('UNAVAILABLE', error.code, message, error);
    }
  }
  return new EngineError('UNAVAILABLE', 'IO', message, error);
}

/** The `{code, retryable}` object a CLI prints for a thrown failure. */
export function failureOf(error: unknown): { code: EngineErrorCode; retryable: boolean; reason: string } {
  const e = toEngineError(error);
  return { code: e.code, retryable: e.retryable, reason: e.reason };
}
