// The world-engine service: one writer per world (architecture §4, spec §5).
//
// Every state change is produced by a pure @mw/core transition on the
// in-memory state. The result is handed to the store, and only after the
// store's COMMIT returned is the in-memory state replaced and success reported.
import {
  CorruptHistoryError,
  GEN_G1_DIGEST,
  UnsupportedVersionError,
  accept as coreAccept,
  adoptDecision as coreAdoptDecision,
  defaultRegistry,
  makeEnv,
  paramsDigestOf,
  switchRules as coreSwitchRules,
  tick as coreTick,
} from '@mw/core';
import type { CommitBundle, Env, Head, RuleRegistry, WorldState } from '@mw/core';
import { ENGINE_ABI, META_UNICODE, openWriter, parseInstant, runtimeUnicodeVersion } from '@mw/store-sqlite';
import type { FaultHook, SqlDriver, WalCheckpoint, WorldManifest, WorldWriter } from '@mw/store-sqlite';
import { systemClock } from './clock.ts';
import type { Clock } from './clock.ts';
import { PortServer } from './port.ts';
import type { PortRequest } from './port.ts';
import { DEFAULT_INTERVAL_MS, Runner } from './runner.ts';
import { EngineError, NOT_AVAILABLE, UNAVAILABLE, WORLD_CLOSED, publicReceipt, toEngineError } from './types.ts';
import type {
  AcceptRequest,
  AcceptResponse,
  AdoptResponse,
  Fatal,
  NotAvailable,
  StatusResponse,
  StepProgress,
  StepResponse,
  SwitchRulesResponse,
  TickResponse,
  Unavailable,
  WorldClosed,
} from './types.ts';

export type EngineOptions = {
  /** rulesDigest → implementation. Default: rule bundle r1 only. */
  readonly registry?: RuleRegistry;
  /** Default: the system clock. */
  readonly clock?: Clock;
  /** SQL adapter. Default: better-sqlite3. */
  readonly driver?: SqlDriver;
  /** Fault hook for the store (default: MW_FAULT from the environment; null disables). */
  readonly fault?: FaultHook | null;
};

export type RunOptions = {
  /** Pulse period in monotonic milliseconds (default 1000). */
  readonly intervalMs?: number;
  /** Open the local request port (default true). */
  readonly port?: boolean;
};

type Gate = NotAvailable | Unavailable | WorldClosed | Fatal | null;

/** Pending jobs, maintained from commit records so that metrics never scan the job table. */
class PendingJobs {
  readonly #due = new Map<string, bigint>();

  constructor(state: WorldState) {
    for (const job of state.rows('job')) if (job.status === 'pending') this.#due.set(job.jobId, BigInt(job.dueTick));
  }

  apply(bundle: CommitBundle): void {
    for (const change of bundle.controlChanges) {
      if (change.table !== 'job' || typeof change.key !== 'string') continue;
      const after = change.after;
      if (after !== null && after['status'] === 'pending' && typeof after['dueTick'] === 'string') {
        this.#due.set(change.key, BigInt(after['dueTick']));
      } else {
        this.#due.delete(change.key);
      }
    }
  }

  get size(): number {
    return this.#due.size;
  }

  /** Pending jobs whose dueTick is at or before `tick`: they were eligible and were held back. */
  dueAtOrBefore(tick: bigint): number {
    let n = 0;
    for (const due of this.#due.values()) if (due <= tick) n += 1;
    return n;
  }
}

export class WorldEngine {
  readonly dir: string;
  readonly manifest: WorldManifest;
  readonly #store: WorldWriter;
  readonly #env: Env;
  readonly #clock: Clock;
  readonly #seasonEndMs: number | null;
  readonly #recordedUnicode: string | null;
  #state: WorldState;
  #jobs: PendingJobs;
  /** A commit failed or could not be confirmed: the head must be re-read before the next transition. */
  #needsResync = false;
  #fatal: Fatal | null = null;
  #lastError: unknown = null;
  #runner: Runner | null = null;
  #port: PortServer | null = null;
  #closed = false;
  #accepts = 0;
  #commitFailures = 0;

  private constructor(
    store: WorldWriter,
    manifest: WorldManifest,
    env: Env,
    clock: Clock,
    state: WorldState,
    recordedUnicode: string | null,
  ) {
    this.dir = store.dir;
    this.manifest = manifest;
    this.#store = store;
    this.#env = env;
    this.#clock = clock;
    this.#state = state;
    this.#jobs = new PendingJobs(state);
    this.#recordedUnicode = recordedUnicode;
    this.#seasonEndMs = manifest.season.endsAt === null ? null : parseInstant(manifest.season.endsAt);
  }

  /**
   * Take the writer lock of the world in `dir`, load and verify its state
   * (both roots recomputed and compared with the head) and return the service.
   *
   * Throws EngineError: UNAVAILABLE (reason WRITER_LOCKED) while another writer
   * lives, NOT_AVAILABLE (NO_WORLD) for a directory without a world,
   * CORRUPT_HISTORY, UNSUPPORTED_VERSION (unknown rules digest, generator,
   * engine ABI, store schema or too old SQLite).
   */
  static open(dir: string, options: EngineOptions = {}): WorldEngine {
    const registry = options.registry ?? defaultRegistry();
    let store: WorldWriter;
    try {
      store = openWriter(dir, {
        ...(options.driver === undefined ? {} : { driver: options.driver }),
        ...(options.fault === undefined ? {} : { fault: options.fault }),
      });
    } catch (e) {
      throw toEngineError(e);
    }
    try {
      const loaded = store.withReadSnapshot((view) => ({
        manifest: view.readManifest(),
        state: view.loadState(),
        genesis: view.readCommit(0n),
        unicode: view.readMeta(META_UNICODE) ?? null,
      }));
      const { manifest, state } = loaded;
      if (loaded.genesis === undefined || loaded.genesis.hash !== manifest.genesisHash) {
        throw new CorruptHistoryError('commit 0 is not the genesis named by the world manifest', { commitNo: '0' });
      }
      if (manifest.gen !== GEN_G1_DIGEST) {
        throw new EngineError('UNSUPPORTED_VERSION', 'UNSUPPORTED_GENERATOR', `unknown generator digest ${manifest.gen}`);
      }
      if (manifest.engineAbi !== ENGINE_ABI) {
        throw new EngineError('UNSUPPORTED_VERSION', 'UNSUPPORTED_ENGINE_ABI', `unknown engine ABI ${manifest.engineAbi}`);
      }
      const env = makeEnv(manifest.seed, manifest.params, registry);
      const rules = state.get('rules', 'rules');
      if (rules === undefined || rules.params !== paramsDigestOf(env.params) || rules.gen !== manifest.gen) {
        throw new CorruptHistoryError('the stored rules row does not belong to the world manifest');
      }
      registry.get(rules.rules); // UnsupportedVersionError for a digest without an implementation
      return new WorldEngine(store, manifest, env, options.clock ?? systemClock, state, loaded.unicode);
    } catch (e) {
      store.close();
      throw toEngineError(e);
    }
  }

  get worldId(): string {
    return this.manifest.worldId;
  }

  /** Head of the last commit this service knows to be durable. */
  head(): Head {
    return this.#state.head();
  }

  /** Cause of the most recent UNAVAILABLE / fatal response, for operator diagnostics. Never sent to clients. */
  get lastError(): unknown {
    return this.#lastError;
  }

  get running(): boolean {
    return this.#runner?.active === true;
  }

  // -------------------------------------------------------------------------
  // Gates and commit
  // -------------------------------------------------------------------------

  #seasonClosed(): boolean {
    return this.#seasonEndMs !== null && this.#clock.wallNow() >= this.#seasonEndMs;
  }

  /**
   * After a failed or unconfirmed commit: ask the database where the head is.
   * Same head as in memory → the commit did not land, nothing to do. Head moved
   * → the commit did land; reload and re-verify the state from the rows.
   */
  #resync(): boolean {
    try {
      const head = this.#store.recover();
      if (head.commitNo !== this.#state.commitNo.toString() || head.logHead !== this.#state.logHead) {
        this.#state = this.#store.loadState();
        this.#jobs = new PendingJobs(this.#state);
      }
      this.#needsResync = false;
      return true;
    } catch (e) {
      this.#lastError = e;
      if (e instanceof CorruptHistoryError) this.#fatal = { code: 'CORRUPT_HISTORY', retryable: false };
      return false;
    }
  }

  /** The fatal code once one was hit, UNAVAILABLE otherwise. */
  #failure(): Fatal | Unavailable {
    return this.#fatal ?? UNAVAILABLE;
  }

  /**
   * Checks that precede every transition, in order: world attribution, a fatal
   * condition, resynchronisation after a failed commit, the season gate.
   * `season: false` leaves the season to the caller (accept answers re-sends
   * of accepted keys even when the world is closed).
   */
  #gate(worldId: string | undefined, season = true): Gate {
    if (this.#closed) return UNAVAILABLE;
    if (worldId !== undefined && worldId !== this.manifest.worldId) return NOT_AVAILABLE;
    if (this.#fatal !== null) return this.#fatal;
    if (this.#needsResync && !this.#resync()) return this.#failure();
    if (season && this.#seasonClosed()) return WORLD_CLOSED;
    return null;
  }

  #coreFailure(e: unknown): Fatal | Unavailable {
    this.#lastError = e;
    if (e instanceof UnsupportedVersionError) {
      this.#fatal = { code: 'UNSUPPORTED_VERSION', retryable: false };
      return this.#fatal;
    }
    if (e instanceof CorruptHistoryError) {
      this.#fatal = { code: 'CORRUPT_HISTORY', retryable: false };
      return this.#fatal;
    }
    return UNAVAILABLE;
  }

  /** Persist a transition. The in-memory state is replaced only after COMMIT succeeded. */
  #commit(bundle: CommitBundle, next: WorldState): Fatal | Unavailable | null {
    try {
      this.#store.commit(bundle);
    } catch (e) {
      this.#lastError = e;
      this.#commitFailures += 1;
      if (e instanceof CorruptHistoryError) {
        this.#fatal = { code: 'CORRUPT_HISTORY', retryable: false };
        return this.#fatal;
      }
      this.#needsResync = true;
      return UNAVAILABLE;
    }
    this.#state = next;
    this.#jobs.apply(bundle);
    return null;
  }

  // -------------------------------------------------------------------------
  // accept
  // -------------------------------------------------------------------------

  #acceptNow(request: AcceptRequest): AcceptResponse {
    if (typeof request !== 'object' || typeof request.worldId !== 'string') return NOT_AVAILABLE;
    const gate = this.#gate(request.worldId, false);
    if (gate !== null) return gate;
    const closed = this.#seasonClosed();
    const principalOk = typeof request.principalId === 'string';
    const bodyOk = typeof request.rawBody === 'string' || request.rawBody instanceof Uint8Array;
    if (!principalOk || !bodyOk) {
      if (closed) return WORLD_CLOSED;
      if (!principalOk) return NOT_AVAILABLE;
      return { code: 'INVALID_DECLARATION', retryable: false, detail: 'body must be bytes or text' };
    }
    let result: ReturnType<typeof coreAccept>;
    try {
      result = coreAccept(this.#state, this.#env, request.principalId, request.rawBody);
    } catch (e) {
      return this.#coreFailure(e);
    }
    if (closed) {
      // A closed world takes no new input (spec §13.4), but an already accepted (principal, key, body)
      // still gets its receipt. Everything else (new keys, changed bodies, malformed input) is WORLD_CLOSED.
      return result.code === 'DUPLICATE'
        ? { code: 'DUPLICATE', retryable: false, receipt: publicReceipt(result.receipt) }
        : WORLD_CLOSED;
    }
    switch (result.code) {
      case 'ACCEPTED': {
        const failure = this.#commit(result.commit, result.state);
        if (failure !== null) return failure;
        this.#accepts += 1;
        return { code: 'ACCEPTED', retryable: false, receipt: publicReceipt(result.receipt) };
      }
      case 'DUPLICATE':
        return { code: 'DUPLICATE', retryable: false, receipt: publicReceipt(result.receipt) };
      case 'INVALID_DECLARATION':
        return { code: 'INVALID_DECLARATION', retryable: false, detail: result.detail };
      case 'KEY_REUSED':
        return { code: 'KEY_REUSED', retryable: false };
      case 'NOT_AVAILABLE':
        return NOT_AVAILABLE; // never says why: unknown target and missing authority look the same
      case 'BUSY':
        return { code: 'BUSY', retryable: true, retryAfterTick: result.retryAfterTick };
    }
  }

  /**
   * Accept one command or cancel. Synchronous; returns after the accept commit
   * is durable. A re-send of an already accepted (principal, key, body) returns
   * DUPLICATE with the current receipt — also after a restart.
   * While the real-time runner is active, a tick whose deadline has passed runs first.
   */
  accept(request: AcceptRequest): AcceptResponse {
    this.#runner?.tickIfDue();
    return this.#acceptNow(request);
  }

  /**
   * Like accept, but queued behind earlier requests when the runner is active
   * (the form used by the request port). Without a runner it is served at once.
   */
  submit(request: AcceptRequest): Promise<AcceptResponse> {
    const runner = this.#runner;
    if (runner?.active === true) return runner.submit(request);
    return Promise.resolve(this.#acceptNow(request));
  }

  // -------------------------------------------------------------------------
  // tick
  // -------------------------------------------------------------------------

  #tickNow(worldId: string | undefined, lagMs: number | null): TickResponse {
    const gate = this.#gate(worldId);
    if (gate !== null) return gate;
    const startedAt = this.#clock.now();
    const wallMs = this.#clock.wallNow();
    let result: ReturnType<typeof coreTick>;
    try {
      result = coreTick(this.#state, this.#env);
    } catch (e) {
      return this.#coreFailure(e);
    }
    const failure = this.#commit(result.commit, result.state);
    if (failure !== null) return failure;
    const tick = BigInt(result.commit.record.tickAfter);
    try {
      this.#store.appendOpsTick({
        tick,
        wallMs: BigInt(Math.round(wallMs)),
        durationUs: BigInt(Math.max(0, Math.round((this.#clock.now() - startedAt) * 1000))),
        executed: BigInt(result.commit.record.executed.length),
        deferred: BigInt(this.#jobs.dueAtOrBefore(tick)),
        queueLen: BigInt(this.#jobs.size),
        lagMs: lagMs === null ? null : BigInt(Math.round(lagMs)),
      });
    } catch (e) {
      this.#lastError = e; // metrics never fail a committed tick
    }
    return { code: 'TICKED', retryable: false, head: this.#state.head() };
  }

  /**
   * Advance the world by exactly one tick. While the real-time runner is
   * active the pulse owns the tick: a direct call returns UNAVAILABLE.
   */
  tick(request: { readonly worldId?: string } = {}): TickResponse {
    if (this.running) return UNAVAILABLE;
    return this.#tickNow(request.worldId, null);
  }

  /**
   * Test mode: the same tick path `n` times, without the wall clock deciding anything.
   * Stops at the first failure. The answer always carries the tick before and
   * after the call: a caller that loses it re-reads the head instead of retrying.
   */
  step(n: number | bigint, request: { readonly worldId?: string } = {}): StepResponse {
    const count = BigInt(n);
    const tickBefore = this.#state.head().tick;
    const progress = (done: bigint): StepProgress => ({ ticks: done.toString(), tickBefore, tickAfter: this.#state.head().tick });
    if (this.running) return { ...UNAVAILABLE, ...progress(0n) };
    let done = 0n;
    for (; done < count; done += 1n) {
      const r = this.#tickNow(request.worldId, null);
      if (r.code !== 'TICKED') return { ...r, ...progress(done) };
    }
    return { code: 'TICKED', retryable: false, ...progress(done), head: this.#state.head() };
  }

  // -------------------------------------------------------------------------
  // admin transitions (profile §11): not reachable through accept/submit or the request port
  // -------------------------------------------------------------------------

  /**
   * Switch the active rule bundle at a quiescent point (profile §11.1).
   * Goes through the same durable commit path as every other transition.
   */
  switchRules(digest: string): SwitchRulesResponse {
    this.#runner?.tickIfDue();
    const gate = this.#gate(undefined);
    if (gate !== null) return gate;
    let result: ReturnType<typeof coreSwitchRules>;
    try {
      result = coreSwitchRules(this.#state, this.#env, digest);
    } catch (e) {
      return this.#coreFailure(e);
    }
    if (result.code !== 'RULES_SWITCHED') return { code: result.code, retryable: false, detail: result.detail };
    const failure = this.#commit(result.commit, result.state);
    if (failure !== null) return failure;
    return { code: 'RULES_SWITCHED', retryable: false, head: this.#state.head() };
  }

  /**
   * Record an adopted external decision (profile §11.2). The world the
   * envelope must belong to is this engine's own manifest, never something the
   * caller says. Adoption never causes a world effect, and no provider is
   * called here or anywhere on the tick path.
   */
  adoptDecision(rawBody: Uint8Array | string): AdoptResponse {
    this.#runner?.tickIfDue();
    const gate = this.#gate(undefined);
    if (gate !== null) return gate;
    if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) {
      return { code: 'INVALID_DECLARATION', retryable: false, detail: 'body must be bytes or text' };
    }
    let result: ReturnType<typeof coreAdoptDecision>;
    try {
      result = coreAdoptDecision(this.#state, this.#env, this.manifest.worldId, rawBody);
    } catch (e) {
      return this.#coreFailure(e);
    }
    if (result.code !== 'ADOPTED') return { code: result.code, retryable: false, detail: result.detail };
    const failure = this.#commit(result.commit, result.state);
    if (failure !== null) return failure;
    return { code: 'ADOPTED', retryable: false, head: this.#state.head() };
  }

  /** Checkpoint the WAL into the database file (operational; no effect on history). */
  checkpoint(): WalCheckpoint {
    return this.#store.checkpoint();
  }

  // -------------------------------------------------------------------------
  // real-time runner and request port
  // -------------------------------------------------------------------------

  /**
   * Start the real-time runner: one tick per pulse of `intervalMs`, accepts
   * served between pulses, and (unless `port: false`) the local request port.
   * Resolves once the port is listening and the first pulse is armed.
   */
  async run(options: RunOptions = {}): Promise<void> {
    if (this.#closed) throw new EngineError('UNAVAILABLE', 'CLOSED', 'the engine is closed');
    if (this.#runner !== null) throw new EngineError('UNAVAILABLE', 'ALREADY_RUNNING', 'the runner is already active');
    const runner = new Runner({
      clock: this.#clock,
      intervalMs: options.intervalMs ?? DEFAULT_INTERVAL_MS,
      tick: (lagMs) => this.#tickNow(undefined, lagMs),
      accept: (request) => this.#acceptNow(request),
    });
    this.#runner = runner;
    if (options.port !== false) {
      const port = new PortServer(this.dir, (request) => this.#servePort(request));
      try {
        await port.listen();
      } catch (e) {
        this.#runner = null;
        throw new EngineError('UNAVAILABLE', 'PORT', `cannot open the request port ${port.path}`, e);
      }
      this.#port = port;
    }
    runner.start();
  }

  #servePort(request: PortRequest): Promise<object> | object {
    if (request.op === 'submit') return this.submit(request.request);
    return this.status({ worldId: request.worldId });
  }

  /** Resolves when no accept is queued (runner mode). */
  whenIdle(): Promise<void> {
    return this.#runner?.whenIdle() ?? Promise.resolve();
  }

  /** Stop the runner and close the request port. The writer stays open; `step`/`tick` work again. */
  async stop(): Promise<void> {
    const port = this.#port;
    this.#port = null;
    this.#runner?.stop();
    this.#runner = null;
    if (port !== null) await port.close();
  }

  status(request: { readonly worldId?: string } = {}): StatusResponse {
    if (request.worldId !== undefined && request.worldId !== this.manifest.worldId) return NOT_AVAILABLE;
    const runner = this.#runner;
    return {
      code: 'OK',
      retryable: false,
      worldId: this.manifest.worldId,
      head: this.#state.head(),
      running: this.running,
      intervalMs: runner === null ? null : runner.intervalMs,
      queueLength: runner === null ? 0 : runner.queueLength,
      closed: this.#seasonClosed(),
      accepts: this.#accepts,
      commitFailures: this.#commitFailures,
      runner: runner === null ? null : runner.metrics,
      unicode: { recorded: this.#recordedUnicode, runtime: runtimeUnicodeVersion() },
      sqlite: { driver: this.#store.driver.name, version: this.#store.sqliteVersion },
    };
  }

  /** Stop everything and release the writer lock. Synchronous and idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#runner?.stop();
    this.#runner = null;
    const port = this.#port;
    this.#port = null;
    if (port !== null) void port.close();
    this.#store.close();
  }
}
