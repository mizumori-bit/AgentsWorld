// The world-engine service: one writer per world (architecture §4, spec §5).
//
// Every state change is produced by a pure @mw/core transition on the
// in-memory state. The result is handed to the store, and only after the
// store's COMMIT returned is the in-memory state replaced and success reported.
import {
  CorruptHistoryError,
  UnsupportedVersionError,
  accept as coreAccept,
  adoptDecision as coreAdoptDecision,
  defaultRegistry,
  generatorOf,
  incarnate as coreIncarnate,
  makeWorldEnv,
  paramsDigestOf,
  switchRules as coreSwitchRules,
  tick as coreTick,
} from '@mw/core';
import type { CommitBundle, Head, RuleRegistry, WorldEnv, WorldState } from '@mw/core';
import { ENGINE_ABI, META_UNICODE, openWriter, parseInstant, runtimeUnicodeVersion } from '@mw/store-sqlite';
import type { FaultHook, SqlDriver, WalCheckpoint, WorldManifest, WorldWriter } from '@mw/store-sqlite';
import { systemClock } from './clock.ts';
import type { Clock } from './clock.ts';
import { PortServer, lineLimitFor } from './port.ts';
import type { PortRequest } from './port.ts';
import { contractOf, contractsOf, definitionOf, experienceOf, inventionOf, observedBodyOf, orgOf, orgsOf, perceptionOf, pollOf, proposalOf, researchPageOf, selfOf } from './principal.ts';
import type {
  ContractListResponse,
  ContractResponse,
  DefinitionResponse,
  ExperienceRequest,
  ExperienceResponse,
  InventionResponse,
  OrgListResponse,
  OrgResponse,
  PerceptionResponse,
  PollResponse,
  ProposalResponse,
  ReadPositions,
  ResearchPageRequest,
  ResearchPageResponse,
  SelfResponse,
} from './principal.ts';
import { DEFAULT_INTERVAL_MS, Runner } from './runner.ts';
import { EngineError, NOT_AVAILABLE, UNAVAILABLE, WORLD_CLOSED, busy, haltAnswer, toEngineError } from './types.ts';
import type {
  AcceptRequest,
  AcceptResponse,
  AdoptResponse,
  Busy,
  Fatal,
  Halt,
  IncarnateResponse,
  NotAvailable,
  StatusResponse,
  StepResponse,
  SwitchRulesResponse,
  TickResponse,
  Unavailable,
  WorldClosed,
} from './types.ts';

export type EngineOptions = {
  /** rulesDigest → implementation. Default: rule bundle r2 version 1 only. */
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
  /** Longest the accept queue may grow; a request beyond it is answered BUSY (default 64). */
  readonly maxQueue?: number;
  /** Connections the request port serves at the same time; another one is answered BUSY (default 32). */
  readonly maxConnections?: number;
  /**
   * Called once if the runner halts by itself (a safe stop after a fatal code
   * or repeated commit failures). From then on every request that would change
   * the world gets the halt code, until `stop()` and `run()` again — or, for a
   * process that only runs the world, until the process is restarted.
   */
  readonly onHalt?: (halt: Halt) => void;
};

type Gate = NotAvailable | Unavailable | WorldClosed | Fatal | null;

const RUNNING = busy('RUNNING');

export class WorldEngine {
  readonly dir: string;
  readonly manifest: WorldManifest;
  readonly #store: WorldWriter;
  readonly #env: WorldEnv;
  readonly #clock: Clock;
  readonly #seasonEndMs: number | null;
  readonly #recordedUnicode: string | null;
  #state: WorldState;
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
    env: WorldEnv,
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
    this.#recordedUnicode = recordedUnicode;
    this.#seasonEndMs = manifest.season.endsAt === null ? null : parseInstant(manifest.season.endsAt);
  }

  /**
   * Take the writer lock of the world in `dir`, load and verify its state
   * (both roots recomputed and compared with the head) and return the service.
   *
   * Throws EngineError: BUSY (reason WRITER_LOCKED) while another writer
   * lives, NOT_AVAILABLE (NO_WORLD) for a directory without a world,
   * CORRUPT_HISTORY, UNSUPPORTED_VERSION (a world made under another
   * implementation profile such as v1 — reason UNSUPPORTED_WORLD —, an unknown
   * rules digest, generator, engine ABI, store schema or too old SQLite).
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
      if (generatorOf(manifest.gen) === undefined) {
        throw new EngineError('UNSUPPORTED_VERSION', 'UNSUPPORTED_GENERATOR', `unknown generator digest ${manifest.gen}`);
      }
      if (manifest.engineAbi !== ENGINE_ABI) {
        throw new EngineError('UNSUPPORTED_VERSION', 'UNSUPPORTED_ENGINE_ABI', `unknown engine ABI ${manifest.engineAbi}`);
      }
      const env = makeWorldEnv(manifest.seed, manifest.params, registry);
      const rules = state.get('rules', 'rules');
      if (rules === undefined || rules.params !== paramsDigestOf(env.params) || rules.gen !== manifest.gen) {
        throw new CorruptHistoryError('the stored rules row does not belong to the world manifest');
      }
      registry.getFor(manifest.gen, rules.rules); // UnsupportedVersionError for a digest without an implementation in the generator's family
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

  /** The real-time runner is pulsing (started, not stopped, not halted). */
  get running(): boolean {
    return this.#runner?.active === true;
  }

  /** Why the runner halted by itself; null unless it did (and was not stopped since). */
  get halt(): Halt | null {
    return this.#runner?.halt ?? null;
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
    const halt = this.#runner?.halt ?? null;
    if (halt !== null) return haltAnswer(halt); // a halted world takes nothing until the runner is restarted
    if (this.#needsResync && !this.#resync()) return this.#failure();
    if (season && this.#seasonClosed()) return WORLD_CLOSED;
    return null;
  }

  /**
   * While a runner exists, it owns the tick: a direct tick/step is BUSY (or
   * gets the halt code once the runner halted). World attribution comes first.
   */
  #refuseWhileRunning(worldId: string | undefined): Busy | NotAvailable | Unavailable | Fatal | null {
    const runner = this.#runner;
    if (runner === null) return null;
    if (worldId !== undefined && worldId !== this.manifest.worldId) return NOT_AVAILABLE;
    return runner.halt === null ? RUNNING : haltAnswer(runner.halt);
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
        ? { code: 'DUPLICATE', retryable: false, receipt: result.receipt }
        : WORLD_CLOSED;
    }
    switch (result.code) {
      case 'ACCEPTED': {
        const failure = this.#commit(result.commit, result.state);
        if (failure !== null) return failure;
        this.#accepts += 1;
        return { code: 'ACCEPTED', retryable: false, receipt: result.receipt };
      }
      case 'DUPLICATE':
        return { code: 'DUPLICATE', retryable: false, receipt: result.receipt };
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
   * (the form used by the request port): BUSY at once when the queue is full,
   * the halt code at once when the runner halted. Without a runner it is served at once.
   */
  submit(request: AcceptRequest): Promise<AcceptResponse> {
    const runner = this.#runner;
    if (runner !== null) return runner.submit(request);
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
      // the derived index of pending jobs (core): no scan of the job table, however long the history
      const state = this.#state;
      this.#store.appendOpsTick({
        tick,
        wallMs: BigInt(Math.round(wallMs)),
        durationUs: BigInt(Math.max(0, Math.round((this.#clock.now() - startedAt) * 1000))),
        executed: BigInt(result.commit.record.executed.length),
        // pending jobs that were due by this tick and were held back
        deferred: BigInt(state.duePendingJobs(tick).length),
        queueLen: BigInt(state.pendingJobs().length),
        lagMs: lagMs === null ? null : BigInt(Math.round(lagMs)),
      });
    } catch (e) {
      this.#lastError = e; // metrics never fail a committed tick
    }
    return { code: 'TICKED', retryable: false, head: this.#state.head() };
  }

  /**
   * Advance the world by exactly one tick. While the real-time runner exists
   * the pulse owns the tick: a direct call is BUSY (reason RUNNING), or gets
   * the halt code once the runner halted.
   */
  tick(request: { readonly worldId?: string } = {}): TickResponse {
    const refused = this.#refuseWhileRunning(request.worldId);
    if (refused !== null) return refused;
    return this.#tickNow(request.worldId, null);
  }

  /**
   * Test mode: the same tick path `n` times, without the wall clock deciding anything.
   * Stops at the first failure. The answer always carries the tick before and
   * after the call: a caller that loses it re-reads the head instead of retrying.
   * After a failure the head is re-read from the database first, so a tick
   * whose commit landed but was not confirmed is counted in `ticks`/`tickAfter`.
   */
  step(n: number | bigint, request: { readonly worldId?: string } = {}): StepResponse {
    const count = BigInt(n);
    // an earlier unconfirmed commit is not this call's work: start from the durable head
    if (this.#needsResync && !this.#closed && this.#fatal === null) this.#resync();
    const tickBefore = this.#state.head().tick;
    const refused = this.#refuseWhileRunning(request.worldId);
    if (refused !== null) return { ...refused, ticks: '0', tickBefore, tickAfter: tickBefore };
    for (let done = 0n; done < count; done += 1n) {
      const r = this.#tickNow(request.worldId, null);
      if (r.code !== 'TICKED') {
        if (this.#needsResync && !this.#closed) this.#resync();
        // this engine is the only writer (no runner), so the head moved by exactly the ticks this call committed
        const tickAfter = this.#state.head().tick;
        return { ...r, ticks: (BigInt(tickAfter) - BigInt(tickBefore)).toString(), tickBefore, tickAfter };
      }
    }
    const head = this.#state.head();
    return { code: 'TICKED', retryable: false, ticks: count.toString(), tickBefore, tickAfter: head.tick, head };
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
    if (this.#runner !== null) throw new EngineError('BUSY', 'ALREADY_RUNNING', 'the runner is already active');
    const onHalt = options.onHalt;
    const runner = new Runner({
      clock: this.#clock,
      intervalMs: options.intervalMs ?? DEFAULT_INTERVAL_MS,
      ...(options.maxQueue === undefined ? {} : { maxQueue: options.maxQueue }),
      tick: (lagMs) => this.#tickNow(undefined, lagMs),
      accept: (request) => this.#acceptNow(request),
      ...(onHalt === undefined ? {} : { onHalt }),
    });
    // a port that cannot be created (bad limits) must not leave a runner behind
    const port =
      options.port === false
        ? null
        : new PortServer(this.dir, (request) => this.#servePort(request), {
            maxLine: lineLimitFor(BigInt(this.#env.params.limits.maxCommandBytes)),
            ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
          });
    this.#runner = runner;
    if (port !== null) {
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
    switch (request.op) {
      case 'submit':
        return this.submit(request.request);
      case 'status':
        return this.status({ worldId: request.worldId });
      case 'self':
        return this.principalSelf(request);
      case 'perceive':
        return this.principalPerception(request);
      case 'poll':
        return this.principalPoll(request);
      case 'experience':
        return this.principalExperience(request);
      case 'contract':
        return this.principalContract(request);
      case 'contracts':
        return this.principalContracts(request);
      case 'observe':
        return this.principalObserve(request);
      case 'org':
        return this.principalOrg(request);
      case 'orgs':
        return this.principalOrgs(request);
      case 'proposal':
        return this.principalProposal(request);
      case 'research':
        return this.principalResearch(request);
      case 'definition':
        return this.principalDefinition(request);
      case 'invention':
        return this.principalInvention(request);
      case 'incarnate':
        if (request.worldId !== this.manifest.worldId) return NOT_AVAILABLE;
        return this.incarnate(request.principalId, request.settlementId);
    }
  }

  /** The next experience items of the principal's bodies after the given positions (phase2-gateway §3 `poll`). */
  principalPoll(request: { readonly worldId?: string; readonly principalId: string; readonly positions: ReadPositions; readonly max: number }): PollResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return pollOf(this.#state, request);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** A range of experience items of one of the principal's bodies (phase2-gateway §3 `get_experience`). */
  principalExperience(request: { readonly worldId?: string } & ExperienceRequest): ExperienceResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return experienceOf(this.#state, request);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /**
   * Incarnation (phase2-rules-m1 §5), an operator's admin transition: one person of the background
   * population of `settlementId` becomes the body of `principalId`. Goes through the same durable
   * commit path as every other transition; the tick does not advance.
   */
  incarnate(principalId: string, settlementId: string): IncarnateResponse {
    this.#runner?.tickIfDue();
    const gate = this.#gate(undefined);
    if (gate !== null) return gate;
    let result: ReturnType<typeof coreIncarnate>;
    try {
      result = coreIncarnate(this.#state, this.#env, principalId, settlementId);
    } catch (e) {
      return this.#coreFailure(e);
    }
    if (result.code !== 'INCARNATED') return { code: result.code, retryable: false, detail: result.detail };
    const failure = this.#commit(result.commit, result.state);
    if (failure !== null) return failure;
    return { code: 'INCARNATED', retryable: false, actorId: result.actorId, head: this.#state.head() };
  }

  // -------------------------------------------------------------------------
  // principal-facing reads (phase2-gateway §3): the current boundary, as the principal may know it
  // -------------------------------------------------------------------------

  /** Before a read: the closed engine, another world, an unconfirmed commit to settle first. */
  #readGate(worldId: string | undefined, principalId: unknown): NotAvailable | Unavailable | Fatal | null {
    if (this.#closed) return UNAVAILABLE;
    if (worldId !== undefined && worldId !== this.manifest.worldId) return NOT_AVAILABLE;
    if (typeof principalId !== 'string') return NOT_AVAILABLE;
    if (this.#fatal !== null) return this.#fatal;
    if (this.#needsResync && !this.#resync()) return this.#failure();
    return null;
  }

  /** The principal's own body now: position, holdings, vital, home, lifespan, live receipts. NOT_AVAILABLE without one. */
  principalSelf(request: { readonly worldId?: string; readonly principalId: string }): SelfResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return selfOf(this.#state, this.#env, request.principalId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** What the principal's own body perceives now (core's perception view). NOT_AVAILABLE without a body. */
  principalPerception(request: { readonly worldId?: string; readonly principalId: string }): PerceptionResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return perceptionOf(this.#state, this.#env, request.principalId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** One contract, for the owner of one of its parties only (phase3-rules-m1 §8, §11 `get_contract`). */
  principalContract(request: { readonly worldId?: string; readonly principalId: string; readonly contractId: string }): ContractResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return contractOf(this.#state, request.principalId, request.contractId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** The principal's live and recently ended contracts (phase3-rules-m1 §11 `list_contracts`). */
  principalContracts(request: { readonly worldId?: string; readonly principalId: string }): ContractListResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return contractsOf(this.#state, this.#env, request.principalId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** What a body the principal owns, or holds a delegation over, perceives now (phase3-rules-m1 §6). */
  principalObserve(request: { readonly worldId?: string; readonly principalId: string; readonly actorId: string }): PerceptionResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return observedBodyOf(this.#state, this.#env, request.principalId, request.actorId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** One organisation, for the owners of its members only (phase3-rules-m2 §9). */
  principalOrg(request: { readonly worldId?: string; readonly principalId: string; readonly orgId: string }): OrgResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return orgOf(this.#state, this.#env, request.principalId, request.orgId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** The principal's organisations and its bodies' invitations (phase3-rules-m2 §9). */
  principalOrgs(request: { readonly worldId?: string; readonly principalId: string }): OrgListResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return orgsOf(this.#state, this.#env, request.principalId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** One proposal, for the owners of its organisation's members only (phase3-rules-m2 §9). */
  principalProposal(request: { readonly worldId?: string; readonly principalId: string; readonly proposalId: string }): ProposalResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return proposalOf(this.#state, request.principalId, request.proposalId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** A page of the research of one of the principal's own bodies: its findings, proposals and known definitions (phase3-rules-m3 §13), in one read. */
  principalResearch(request: { readonly worldId?: string } & ResearchPageRequest): ResearchPageResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return researchPageOf(this.#state, request);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** One proposal, for the owner of the body that made it (phase3-rules-m3 §13). */
  principalInvention(request: { readonly worldId?: string; readonly principalId: string; readonly inventionId: string }): InventionResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return inventionOf(this.#state, request.principalId, request.inventionId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
  }

  /** A definition one of the principal's bodies knows, in the columns its owner may see (phase3-rules-m3 §13). */
  principalDefinition(request: { readonly worldId?: string; readonly principalId: string; readonly defId: string }): DefinitionResponse | Unavailable | Fatal {
    const gate = this.#readGate(request.worldId, request.principalId);
    if (gate !== null) return gate;
    try {
      return definitionOf(this.#state, request.principalId, request.defId);
    } catch (e) {
      this.#lastError = e;
      return UNAVAILABLE;
    }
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
    // after a failed or unconfirmed commit, report the durable head rather than the last one known in memory
    if (this.#needsResync && !this.#closed && this.#fatal === null) this.#resync();
    const runner = this.#runner;
    const halt = runner?.halt ?? null;
    return {
      code: 'OK',
      retryable: false,
      worldId: this.manifest.worldId,
      head: this.#state.head(),
      running: this.running,
      halted: halt !== null,
      halt,
      intervalMs: runner === null ? null : runner.intervalMs,
      queueLength: runner === null ? 0 : runner.queueLength,
      queueLimit: runner === null ? null : runner.maxQueue,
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
