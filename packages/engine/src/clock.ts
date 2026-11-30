// The only place where the engine reaches real time (architecture §4.3:
// wall time passing alone never advances the tick; time enters through here).

export interface Clock {
  /** Monotonic milliseconds. Used for pulse scheduling, lag and durations. Never compared with wall time. */
  now(): number;
  /** UTC wall clock, milliseconds since the Unix epoch. Used for the season gate and ops_tick.wall_ms. */
  wallNow(): number;
  /** Call `fn` once after `delayMs` of monotonic time. Returns a cancel function. */
  setTimer(delayMs: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  setTimer(delayMs, fn) {
    const handle = setTimeout(fn, Math.max(0, delayMs));
    return () => {
      clearTimeout(handle);
    };
  },
};

type FakeTimer = { readonly due: number; readonly seq: number; readonly fn: () => void };

/**
 * A manually driven clock for tests. Monotonic time and wall time are separate
 * and move only when told to.
 */
export class FakeClock implements Clock {
  #now: number;
  #wall: number;
  #seq = 0;
  #timers: FakeTimer[] = [];

  constructor(start: { now?: number; wall?: number } = {}) {
    this.#now = start.now ?? 0;
    this.#wall = start.wall ?? Date.UTC(2026, 0, 1);
  }

  now(): number {
    return this.#now;
  }

  wallNow(): number {
    return this.#wall;
  }

  setTimer(delayMs: number, fn: () => void): () => void {
    const timer: FakeTimer = { due: this.#now + Math.max(0, delayMs), seq: this.#seq++, fn };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((t) => t !== timer);
    };
  }

  get pendingTimers(): number {
    return this.#timers.length;
  }

  #nextDue(limit: number): FakeTimer | undefined {
    let best: FakeTimer | undefined;
    for (const t of this.#timers) {
      if (t.due > limit) continue;
      if (best === undefined || t.due < best.due || (t.due === best.due && t.seq < best.seq)) best = t;
    }
    return best;
  }

  /**
   * Let `ms` of time pass on both clocks, firing each timer at its own due
   * time (timers armed by a callback fire too if they fall inside the window).
   */
  advance(ms: number): void {
    const target = this.#now + ms;
    for (let t = this.#nextDue(target); t !== undefined; t = this.#nextDue(target)) {
      this.#timers = this.#timers.filter((x) => x !== t);
      this.#wall += Math.max(0, t.due - this.#now);
      this.#now = Math.max(this.#now, t.due);
      t.fn();
    }
    this.#wall += Math.max(0, target - this.#now);
    this.#now = Math.max(this.#now, target);
  }

  /**
   * A stall: both clocks jump by `ms` first, then the timers that were already
   * armed and are now overdue fire late, once each. Timers armed by those
   * callbacks are measured from the new time.
   */
  stall(ms: number): void {
    this.#now += ms;
    this.#wall += ms;
    const overdue = this.#timers.filter((t) => t.due <= this.#now).sort((a, b) => a.due - b.due || a.seq - b.seq);
    for (const t of overdue) {
      if (!this.#timers.includes(t)) continue; // cancelled by an earlier callback
      this.#timers = this.#timers.filter((x) => x !== t);
      t.fn();
    }
  }

  /** Time spent inside an operation: both clocks move, no timer fires (the event loop is busy). */
  spend(ms: number): void {
    this.#now += ms;
    this.#wall += ms;
  }

  /** Move only the wall clock (NTP step, operator change, or simply waiting with no pulse). */
  advanceWall(ms: number): void {
    this.#wall += ms;
  }

  setWall(ms: number): void {
    this.#wall = ms;
  }
}
