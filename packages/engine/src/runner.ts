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
//    A due tick therefore waits for at most the one accept already in progress.
import type { Clock } from './clock.ts';
import { UNAVAILABLE } from './types.ts';
import type { AcceptRequest, AcceptResponse, RunnerMetrics, TickResponse } from './types.ts';

export const DEFAULT_INTERVAL_MS = 1000;
/** Consecutive pulses without a committed tick (UNAVAILABLE) before the runner stops pulsing. */
export const MAX_CONSECUTIVE_FAILURES = 5;

export type RunnerHooks = {
  readonly clock: Clock;
  readonly intervalMs: number;
  /** Run one tick. `lagMs` is how late the pulse is being served. Must not throw. */
  readonly tick: (lagMs: number) => TickResponse;
  /** Run one accept. Must not throw. */
  readonly accept: (request: AcceptRequest) => AcceptResponse;
};

type Queued = { readonly request: AcceptRequest; readonly resolve: (response: AcceptResponse) => void };

export class Runner {
  readonly intervalMs: number;
  readonly #clock: Clock;
  readonly #tick: (lagMs: number) => TickResponse;
  readonly #accept: (request: AcceptRequest) => AcceptResponse;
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
  #halted = false;

  constructor(hooks: RunnerHooks) {
    if (!(hooks.intervalMs > 0)) throw new RangeError('intervalMs must be positive');
    this.intervalMs = hooks.intervalMs;
    this.#clock = hooks.clock;
    this.#tick = hooks.tick;
    this.#accept = hooks.accept;
  }

  get metrics(): RunnerMetrics {
    return {
      ticks: this.#ticks,
      failedPulses: this.#failedPulses,
      overruns: this.#overruns,
      skippedPulses: this.#skippedPulses,
      lastLagMs: this.#lastLagMs,
      maxLagMs: this.#maxLagMs,
      halted: this.#halted,
    };
  }

  get queueLength(): number {
    return this.#queue.length;
  }

  get active(): boolean {
    return this.#started && !this.#stopped;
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
    if (this.#stopped || this.#halted) return;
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
      if (
        response.code === 'CORRUPT_HISTORY' ||
        response.code === 'UNSUPPORTED_VERSION' ||
        this.#consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
      ) {
        // safe stop: no further pulses; accepts keep answering with their own codes
        this.#halted = true;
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

  /** If the tick deadline has passed, run that tick now. Called before any accept starts. */
  tickIfDue(): void {
    if (!this.active || this.#halted) return;
    if (this.#clock.now() >= this.#nextDue) {
      this.#cancelTimer?.();
      this.#cancelTimer = null;
      this.#pulse();
    }
  }

  /** Queue one accept request. Resolves with its response (UNAVAILABLE when the runner stops first). */
  submit(request: AcceptRequest): Promise<AcceptResponse> {
    if (!this.active) return Promise.resolve(UNAVAILABLE);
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
    if (this.#stopped) return;
    this.tickIfDue();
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
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const w of waiters) w();
  }

  /** Resolves once the accept queue is empty. */
  whenIdle(): Promise<void> {
    if (this.#queue.length === 0 && !this.#drainScheduled) return Promise.resolve();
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
    for (const item of this.#queue.splice(0)) item.resolve(UNAVAILABLE);
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const w of waiters) w();
  }
}
