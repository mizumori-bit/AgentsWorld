// Real-time pulse runner (implementation spec §5.6).
//
// Everything the runner triggers is synchronous (a core transition plus one
// SQLite transaction) and runs on the single JS thread, so two ticks, or a
// tick and an accept, can never overlap. The runner only decides the ORDER:
//
//  - each pulse requests exactly one tick;
//  - a pulse that is served late still produces exactly one tick; if that tick
//    ends after the following pulse was due, the period is re-armed from "now"
//    and the pulses in between are dropped — never replayed as a burst;
//  - queued accepts are served one per event-loop turn, and before starting
//    any accept the runner checks the tick deadline: a due tick goes first.
//    A due tick therefore waits for at most the one accept already in progress;
//  - the accept queue is bounded ("tickを待つ間の受付は有界"): a request that
//    finds it full is answered BUSY at once and leaves no trace;
//  - after a fatal code, or MAX_CONSECUTIVE_FAILURES pulses in a row without a
//    committed tick, the runner halts (a safe stop): it stops pulsing, answers
//    everything queued and everything that arrives later with the halt code,
//    and tells its owner once.
import type { Clock } from './clock.ts';
import { UNAVAILABLE, busy, haltAnswer } from './types.ts';
import type { AcceptRequest, AcceptResponse, Halt, RunnerMetrics, TickResponse } from './types.ts';

export const DEFAULT_INTERVAL_MS = 1000;
/** Consecutive pulses without a committed tick (UNAVAILABLE) before the runner stops pulsing. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** Default limit of the accept queue (architecture §11). */
export const DEFAULT_MAX_QUEUE = 64;

const QUEUE_FULL = busy('QUEUE_FULL');

export type RunnerHooks = {
  readonly clock: Clock;
  readonly intervalMs: number;
  /** Longest the accept queue may grow (default DEFAULT_MAX_QUEUE). */
  readonly maxQueue?: number;
  /** Run one tick. `lagMs` is how late the pulse is being served. Must not throw. */
  readonly tick: (lagMs: number) => TickResponse;
  /** Run one accept. Must not throw. */
  readonly accept: (request: AcceptRequest) => AcceptResponse;
  /** Called once when the runner halts by itself. Must not throw. */
  readonly onHalt?: (halt: Halt) => void;
};

type Queued = { readonly request: AcceptRequest; readonly resolve: (response: AcceptResponse) => void };

export class Runner {
  readonly intervalMs: number;
  readonly maxQueue: number;
  readonly #clock: Clock;
  readonly #tick: (lagMs: number) => TickResponse;
  readonly #accept: (request: AcceptRequest) => AcceptResponse;
  readonly #onHalt: ((halt: Halt) => void) | undefined;
  readonly #queue: Queued[] = [];
  #idleWaiters: (() => void)[] = [];
  #nextDue = 0;
  #cancelTimer: (() => void) | null = null;
  #drainScheduled = false;
  #started = false;
  #stopped = false;
  #consecutiveFailures = 0;

  #ticks = 0;
  #failedPulses = 0;
  #overruns = 0;
  #skippedPulses = 0;
  #lastLagMs = 0;
  #maxLagMs = 0;
  #halt: Halt | null = null;

  constructor(hooks: RunnerHooks) {
    if (!(hooks.intervalMs > 0)) throw new RangeError('intervalMs must be positive');
    const maxQueue = hooks.maxQueue ?? DEFAULT_MAX_QUEUE;
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 1) throw new RangeError('maxQueue must be a positive integer');
    this.intervalMs = hooks.intervalMs;
    this.maxQueue = maxQueue;
    this.#clock = hooks.clock;
    this.#tick = hooks.tick;
    this.#accept = hooks.accept;
    this.#onHalt = hooks.onHalt;
  }

  get metrics(): RunnerMetrics {
    return {
      ticks: this.#ticks,
      failedPulses: this.#failedPulses,
      overruns: this.#overruns,
      skippedPulses: this.#skippedPulses,
      lastLagMs: this.#lastLagMs,
      maxLagMs: this.#maxLagMs,
      halted: this.#halt !== null,
    };
  }

  get queueLength(): number {
    return this.#queue.length;
  }

  /** Started, not stopped, not halted: the runner owns the tick and serves accepts. */
  get active(): boolean {
    return this.#started && !this.#stopped && this.#halt === null;
  }

  /** Why the runner halted by itself; null while it runs (or after an orderly stop). */
  get halt(): Halt | null {
    return this.#halt;
  }

  /** Arm the first pulse one interval from now. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#nextDue = this.#clock.now() + this.intervalMs;
    this.#arm();
  }

  #arm(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    if (!this.active) return;
    this.#cancelTimer = this.#clock.setTimer(this.#nextDue - this.#clock.now(), () => {
      this.#cancelTimer = null;
      if (this.active) this.#pulse();
    });
  }

  /** Serve the pulse that is due: one tick, then schedule the next pulse. */
  #pulse(): void {
    const due = this.#nextDue;
    const lag = Math.max(0, this.#clock.now() - due);
    this.#lastLagMs = lag;
    if (lag > this.#maxLagMs) this.#maxLagMs = lag;

    let response: TickResponse;
    try {
      response = this.#tick(lag);
    } catch {
      response = UNAVAILABLE;
    }
    if (response.code === 'TICKED') {
      this.#ticks += 1;
      this.#consecutiveFailures = 0;
    } else {
      this.#failedPulses += 1;
      if (response.code === 'UNAVAILABLE') this.#consecutiveFailures += 1;
      if (response.code === 'CORRUPT_HISTORY') {
        this.#haltWith({ code: 'CORRUPT_HISTORY', retryable: false, reason: 'CORRUPT_HISTORY' });
        return;
      }
      if (response.code === 'UNSUPPORTED_VERSION') {
        this.#haltWith({ code: 'UNSUPPORTED_VERSION', retryable: false, reason: 'UNSUPPORTED_VERSION' });
        return;
      }
      if (this.#consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        this.#haltWith({ code: 'UNAVAILABLE', retryable: true, reason: 'COMMIT_FAILURES' });
        return;
      }
    }

    const done = this.#clock.now();
    const scheduled = due + this.intervalMs;
    if (done >= scheduled) {
      // overrun: the following pulse (or several) came due while this one was served
      this.#overruns += 1;
      this.#skippedPulses += Math.floor((done - due) / this.intervalMs);
      this.#nextDue = done + this.intervalMs;
    } else {
      this.#nextDue = scheduled;
    }
    this.#arm();
  }

  /** Safe stop: no further pulses; whatever waits in the queue is answered with the halt code. */
  #haltWith(halt: Halt): void {
    this.#halt = halt;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#answerQueued(haltAnswer(halt));
    try {
      this.#onHalt?.(halt);
    } catch {
      // the owner's handler must not break the runner's bookkeeping
    }
  }

  #answerQueued(response: AcceptResponse): void {
    for (const item of this.#queue.splice(0)) item.resolve(response);
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const w of waiters) w();
  }

  /** If the tick deadline has passed, run that tick now. Called before any accept starts. */
  tickIfDue(): void {
    if (!this.active) return;
    if (this.#clock.now() >= this.#nextDue) {
      this.#cancelTimer?.();
      this.#cancelTimer = null;
      this.#pulse();
    }
  }

  /**
   * Queue one accept request. Resolves with its response: BUSY at once when the
   * queue is full, the halt code at once when the runner halted, UNAVAILABLE
   * when the runner stops first.
   */
  submit(request: AcceptRequest): Promise<AcceptResponse> {
    if (this.#halt !== null) return Promise.resolve(haltAnswer(this.#halt));
    if (!this.active) return Promise.resolve(UNAVAILABLE);
    if (this.#queue.length >= this.maxQueue) return Promise.resolve(QUEUE_FULL);
    return new Promise<AcceptResponse>((resolve) => {
      this.#queue.push({ request, resolve });
      this.#scheduleDrain();
    });
  }

  #scheduleDrain(): void {
    if (this.#drainScheduled) return;
    this.#drainScheduled = true;
    setImmediate(() => {
      this.#drainScheduled = false;
      this.#drainOne();
    });
  }

  #drainOne(): void {
    if (this.active) {
      this.tickIfDue();
      // a tick that halted the runner has answered and emptied the queue: nothing is accepted after a halt
      const item = this.#queue.shift();
      if (item !== undefined) {
        let response: AcceptResponse;
        try {
          response = this.#accept(item.request);
        } catch {
          response = UNAVAILABLE;
        }
        item.resolve(response);
      }
      if (this.#queue.length > 0) {
        this.#scheduleDrain();
        return;
      }
    }
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const w of waiters) w();
  }

  /** Resolves once the accept queue is empty. */
  whenIdle(): Promise<void> {
    if ((this.#queue.length === 0 && !this.#drainScheduled) || !this.active) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  /** Stop pulsing and answer every queued request with UNAVAILABLE. Idempotent. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#answerQueued(UNAVAILABLE);
  }
}
