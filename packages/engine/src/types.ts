// Request and response shapes of the world-engine service. Every response is a
// plain JSON object with `code` and `retryable` (architecture §7, profile §9).
import {
  CorruptHistoryError,
  InvalidParamsError,
  UnsupportedVersionError,
} from '@mw/core';
import type { Head, PublicReceipt } from '@mw/core';

export type { PublicReceipt } from '@mw/core';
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
 * Why a request was refused with BUSY before anything was attempted (profile §9:
 * BUSY without `retryAfterTick`). Nothing was recorded; the same request can be re-sent.
 *
 *  - QUEUE_FULL: the accept queue of the running world is at its limit (spec §5.6, bounded).
 *  - TOO_MANY_CONNECTIONS: the request port is serving as many connections as it allows.
 *  - WRITER_LOCKED: another process holds the writer lock (a running world for `step`, a one-shot command, …).
 *  - RUNNING: the real-time runner of this process owns the tick.
 */
export type BusyReason = 'QUEUE_FULL' | 'TOO_MANY_CONNECTIONS' | 'WRITER_LOCKED' | 'RUNNING';
export type Busy = { readonly code: 'BUSY'; readonly retryable: true; readonly reason: BusyReason };

export function busy(reason: BusyReason): Busy {
  return Object.freeze({ code: 'BUSY', retryable: true, reason });
}

/**
 * Why the real-time runner stopped pulsing by itself (a safe stop). Until the
 * runner is stopped and started again, every request that would change the
 * world is answered with `code` (UNAVAILABLE, or the fatal code).
 */
export type HaltReason = 'COMMIT_FAILURES' | 'CORRUPT_HISTORY' | 'UNSUPPORTED_VERSION';
export type Halt =
  | { readonly code: 'UNAVAILABLE'; readonly retryable: true; readonly reason: 'COMMIT_FAILURES' }
  | { readonly code: 'CORRUPT_HISTORY'; readonly retryable: false; readonly reason: 'CORRUPT_HISTORY' }
  | { readonly code: 'UNSUPPORTED_VERSION'; readonly retryable: false; readonly reason: 'UNSUPPORTED_VERSION' };

/** The answer a halted world gives to requests: the halt code alone. */
export function haltAnswer(halt: Halt): Unavailable | Fatal {
  return halt.code === 'UNAVAILABLE' ? UNAVAILABLE : { code: halt.code, retryable: false };
}

/**
 * Principal-facing responses (profile v2 §8.3 "主体向けの応答"): `submit` (direct or
 * through the request port), `receipt` and `observe` carry only the public receipt
 * (core's `publicReceiptOf`: per-principal `principalSeq`, no acceptSeq / orderId /
 * jobId / enqueueSeq / deltaSeq), the current tick, and position / balances of the
 * principal's own actors — never a Head field (commitNo, lastAccept, lastDelta,
 * enqueueSeq, roots, logHead), which would expose world-wide activity. Refusals
 * carry fixed texts only. Operator answers (tick, step, status, admin) keep the Head.
 */
export type AcceptResponse =
  | { readonly code: 'ACCEPTED' | 'DUPLICATE'; readonly retryable: false; readonly receipt: PublicReceipt }
  | { readonly code: 'INVALID_DECLARATION'; readonly retryable: false; readonly detail: string }
  | { readonly code: 'KEY_REUSED'; readonly retryable: false }
  | { readonly code: 'BUSY'; readonly retryable: true; readonly retryAfterTick: string }
  | Busy
  | NotAvailable
  | Unavailable
  | WorldClosed
  | Fatal;

export type TickResponse =
  | { readonly code: 'TICKED'; readonly retryable: false; readonly head: Head }
  | Busy
  | NotAvailable
  | Unavailable
  | WorldClosed
  | Fatal;

/**
 * Ticks have no idempotency key (architecture §7): a caller that loses this
 * answer must re-read the head, never retry. Every answer therefore says where
 * the world stood before and after the call. `ticks` is the number of ticks
 * committed by this call, also when it stopped early — including a tick whose
 * commit landed but could not be confirmed (the head is re-read from the
 * database before the answer is made).
 */
export type StepProgress = { readonly ticks: string; readonly tickBefore: string; readonly tickAfter: string };

export type StepResponse =
  | ({ readonly code: 'TICKED'; readonly retryable: false; readonly head: Head } & StepProgress)
  | ((Busy | NotAvailable | Unavailable | WorldClosed | Fatal) & StepProgress);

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

/** Incarnation (phase2-rules-m1 §5): an operator's answer, so it carries the new body's actor and the head. */
export type IncarnateResponse =
  | { readonly code: 'INCARNATED'; readonly retryable: false; readonly actorId: string; readonly head: Head }
  | AdminRejection<'INVALID_DECLARATION' | 'NOT_AVAILABLE' | 'ALREADY_INCARNATE' | 'NO_POPULATION'>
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
      /** The real-time runner is pulsing (started, not stopped, not halted). */
      readonly running: boolean;
      /** The runner stopped itself (a safe stop): the world takes nothing until the runner is restarted. */
      readonly halted: boolean;
      /** Why it halted, and the code every request now gets; null unless halted. */
      readonly halt: Halt | null;
      readonly intervalMs: number | null;
      readonly queueLength: number;
      /** Longest the accept queue may grow while the runner is active (beyond it: BUSY); null without a runner. */
      readonly queueLimit: number | null;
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
  | 'BUSY'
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
    this.retryable = code === 'UNAVAILABLE' || code === 'BUSY';
    this.reason = reason;
  }
}

/**
 * File-system errors that describe the request, not the moment: the named
 * target is a file, exists, or is not empty. Retrying the same request cannot
 * succeed. (The store reports these situations with its own codes; the raw
 * forms remain for paths it does not classify, e.g. a restore that lost a race.)
 */
const TARGET_ERRNO: { readonly [errno: string]: string } = {
  EEXIST: 'TARGET_EXISTS',
  ENOTDIR: 'TARGET_NOT_DIRECTORY',
  EISDIR: 'TARGET_IS_DIRECTORY',
  ENOTEMPTY: 'TARGET_NOT_EMPTY',
};

function errnoOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : undefined;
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
    // by name: the store's set of codes grows (TARGET_* and STALE_SIDE_FILES are newer than this switch's type)
    const code: string = error.code;
    switch (code) {
      case 'NO_WORLD':
        return new EngineError('NOT_AVAILABLE', code, message, error);
      case 'WORLD_EXISTS':
      case 'INVALID_MANIFEST':
      case 'INVALID_GENESIS':
      case 'BAD_FAULT_SPEC':
      case 'TARGET_NOT_EMPTY':
      case 'TARGET_NOT_DIRECTORY':
      case 'STALE_SIDE_FILES':
        return new EngineError('INVALID_DECLARATION', code, message, error);
      case 'UNSUPPORTED_SQLITE':
      case 'UNSUPPORTED_STORE':
      case 'UNSUPPORTED_WORLD': // a world of another implementation profile (v1): profile v2 §13.3
        return new EngineError('UNSUPPORTED_VERSION', code, message, error);
      case 'WRITER_LOCKED':
        // writer-lock contention: nothing was attempted (profile §9, architecture §11)
        return new EngineError('BUSY', code, message, error);
      case 'STALE_HEAD':
      case 'COMMIT_FAILED':
      case 'CLOSED':
        return new EngineError('UNAVAILABLE', code, message, error);
    }
    return new EngineError('UNAVAILABLE', code, message, error);
  }
  const target = TARGET_ERRNO[errnoOf(error) ?? ''];
  if (target !== undefined) return new EngineError('INVALID_DECLARATION', target, message, error);
  return new EngineError('UNAVAILABLE', 'IO', message, error);
}

/** The `{code, retryable}` object a CLI prints for a thrown failure. */
export function failureOf(error: unknown): { code: EngineErrorCode; retryable: boolean; reason: string } {
  const e = toEngineError(error);
  return { code: e.code, retryable: e.retryable, reason: e.reason };
}
