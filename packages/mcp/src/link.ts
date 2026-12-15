// How the gateway reaches its world, keeping exactly one writer (phase2-gateway §1):
//  - in the writer's own process (`mw serve` holding the world, like `mw run`): the engine itself;
//  - beside a running world (`mw run` or another `mw serve` holds the writer lock): its request
//    port, for commands and for the principal-facing reads alike.
// Either way commands go through the world's accept queue (BUSY when full), and reads describe one
// committed boundary of the writer's in-memory state.
import { isG2Params } from '@mw/core';
import type { G2Params, WorldParams } from '@mw/core';
import { principalReadViaPort, requestViaPort, statusViaPort, submitViaPort } from '@mw/engine';
import type {
  AcceptResponse,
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
  WorldEngine,
} from '@mw/engine';

/** What a link answers besides the world's own answers: the world could not be reached (retryable). */
export type LinkFailure = { readonly code: string; readonly retryable: boolean };

export interface WorldLink {
  /** `writer`: the engine is in this process; `attached`: through the request port of another process. */
  readonly mode: 'writer' | 'attached';
  readonly worldId: string;
  readonly params: G2Params;
  /** The world's directory, for read-only reads beside the link (other bodies in sight); null when there is none. */
  readonly dir: string | null;
  submit(principalId: string, rawBody: Uint8Array | string): Promise<AcceptResponse>;
  self(principalId: string): Promise<SelfResponse | LinkFailure>;
  perceive(principalId: string): Promise<PerceptionResponse | LinkFailure>;
  poll(principalId: string, positions: ReadPositions, max: number): Promise<PollResponse | LinkFailure>;
  experience(request: ExperienceRequest): Promise<ExperienceResponse | LinkFailure>;
  /** One contract, for the owner of one of its parties only (phase3-rules-m1 §8); NOT_AVAILABLE for anybody else and for an unknown one. */
  contract(principalId: string, contractId: string): Promise<ContractResponse | LinkFailure>;
  /** The principal's live and recently ended contracts (phase3-rules-m1 §11). */
  contracts(principalId: string): Promise<ContractListResponse | LinkFailure>;
  /** What a body perceives, for its owner or for a principal holding a delegation over it now (phase3-rules-m1 §6). */
  observe(principalId: string, actorId: string): Promise<PerceptionResponse | LinkFailure>;
  /** An organisation, for the owners of its members only (phase3-rules-m2 §9); NOT_AVAILABLE for anybody else and for an unknown one. */
  org(principalId: string, orgId: string): Promise<OrgResponse | LinkFailure>;
  /** The principal's organisations and its bodies' invitations. */
  orgs(principalId: string): Promise<OrgListResponse | LinkFailure>;
  /** One proposal, for the owners of its organisation's members only. */
  proposal(principalId: string, proposalId: string): Promise<ProposalResponse | LinkFailure>;
  /**
   * A page of the research of one of the principal's bodies (its living body when none is named), for its owner only
   * (phase3-rules-m3 §13), in one request: findings, proposals under review, known definitions with their visible
   * columns and the newest decided proposals; or, after `before`, the next decided ones. NOT_AVAILABLE for anybody else.
   */
  research(request: ResearchPageRequest): Promise<ResearchPageResponse | LinkFailure>;
  /** One proposal, for the owner of the body that made it only; NOT_AVAILABLE otherwise, whether it exists or not. */
  invention(principalId: string, inventionId: string): Promise<InventionResponse | LinkFailure>;
  /** A definition one of the principal's bodies knows, in the columns it may see (phase3-rules-m3 §13); NOT_AVAILABLE otherwise, whether it exists or not. */
  definition(principalId: string, defId: string): Promise<DefinitionResponse | LinkFailure>;
  /** The real-time pulse of the world in ms (one tick), or null when it is not running. */
  intervalMs(): Promise<number | null>;
}

function g2(params: WorldParams): G2Params {
  if (!isG2Params(params)) throw new TypeError('the Muse gateway serves g2 worlds only');
  return params;
}

/** The gateway inside the writer's process. */
export class EngineLink implements WorldLink {
  readonly mode = 'writer' as const;
  readonly worldId: string;
  readonly params: G2Params;
  readonly dir: string;
  readonly #engine: WorldEngine;

  constructor(engine: WorldEngine) {
    this.#engine = engine;
    this.dir = engine.dir;
    this.worldId = engine.worldId;
    this.params = g2(engine.manifest.params);
  }

  submit(principalId: string, rawBody: Uint8Array | string): Promise<AcceptResponse> {
    return this.#engine.submit({ worldId: this.worldId, principalId, rawBody });
  }

  self(principalId: string): Promise<SelfResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalSelf({ worldId: this.worldId, principalId }));
  }

  perceive(principalId: string): Promise<PerceptionResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalPerception({ worldId: this.worldId, principalId }));
  }

  poll(principalId: string, positions: ReadPositions, max: number): Promise<PollResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalPoll({ worldId: this.worldId, principalId, positions, max }));
  }

  experience(request: ExperienceRequest): Promise<ExperienceResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalExperience({ worldId: this.worldId, ...request }));
  }

  contract(principalId: string, contractId: string): Promise<ContractResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalContract({ worldId: this.worldId, principalId, contractId }));
  }

  contracts(principalId: string): Promise<ContractListResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalContracts({ worldId: this.worldId, principalId }));
  }

  observe(principalId: string, actorId: string): Promise<PerceptionResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalObserve({ worldId: this.worldId, principalId, actorId }));
  }

  org(principalId: string, orgId: string): Promise<OrgResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalOrg({ worldId: this.worldId, principalId, orgId }));
  }

  orgs(principalId: string): Promise<OrgListResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalOrgs({ worldId: this.worldId, principalId }));
  }

  proposal(principalId: string, proposalId: string): Promise<ProposalResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalProposal({ worldId: this.worldId, principalId, proposalId }));
  }

  research(request: ResearchPageRequest): Promise<ResearchPageResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalResearch({ worldId: this.worldId, ...request }));
  }

  invention(principalId: string, inventionId: string): Promise<InventionResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalInvention({ worldId: this.worldId, principalId, inventionId }));
  }

  definition(principalId: string, defId: string): Promise<DefinitionResponse | LinkFailure> {
    return Promise.resolve(this.#engine.principalDefinition({ worldId: this.worldId, principalId, defId }));
  }

  intervalMs(): Promise<number | null> {
    const status = this.#engine.status();
    return Promise.resolve(status.code === 'OK' ? status.intervalMs : null);
  }
}

/** The gateway beside a running world: everything through its request port. */
export class PortLink implements WorldLink {
  readonly mode = 'attached' as const;
  readonly worldId: string;
  readonly params: G2Params;
  readonly dir: string;
  readonly #dir: string;
  readonly #timeoutMs: number;

  constructor(dir: string, worldId: string, params: WorldParams, options: { readonly timeoutMs?: number } = {}) {
    this.#dir = dir;
    this.dir = dir;
    this.worldId = worldId;
    this.params = g2(params);
    this.#timeoutMs = options.timeoutMs ?? 10_000;
  }

  submit(principalId: string, rawBody: Uint8Array | string): Promise<AcceptResponse> {
    return submitViaPort(
      this.#dir,
      { worldId: this.worldId, principalId, rawBody },
      { maxCommandBytes: BigInt(this.params.limits.maxCommandBytes), timeoutMs: this.#timeoutMs },
    );
  }

  async self(principalId: string): Promise<SelfResponse | LinkFailure> {
    return (await principalReadViaPort(this.#dir, 'self', this.worldId, principalId, { timeoutMs: this.#timeoutMs }));
  }

  async perceive(principalId: string): Promise<PerceptionResponse | LinkFailure> {
    return (await principalReadViaPort(this.#dir, 'perceive', this.worldId, principalId, { timeoutMs: this.#timeoutMs }));
  }

  async poll(principalId: string, positions: ReadPositions, max: number): Promise<PollResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'poll', worldId: this.worldId, principalId, positions, max }, { timeoutMs: this.#timeoutMs }));
  }

  async experience(request: ExperienceRequest): Promise<ExperienceResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'experience', worldId: this.worldId, ...request }, { timeoutMs: this.#timeoutMs }));
  }

  async contract(principalId: string, contractId: string): Promise<ContractResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'contract', worldId: this.worldId, principalId, contractId }, { timeoutMs: this.#timeoutMs }));
  }

  async contracts(principalId: string): Promise<ContractListResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'contracts', worldId: this.worldId, principalId }, { timeoutMs: this.#timeoutMs }));
  }

  async observe(principalId: string, actorId: string): Promise<PerceptionResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'observe', worldId: this.worldId, principalId, actorId }, { timeoutMs: this.#timeoutMs }));
  }

  async org(principalId: string, orgId: string): Promise<OrgResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'org', worldId: this.worldId, principalId, orgId }, { timeoutMs: this.#timeoutMs }));
  }

  async orgs(principalId: string): Promise<OrgListResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'orgs', worldId: this.worldId, principalId }, { timeoutMs: this.#timeoutMs }));
  }

  async proposal(principalId: string, proposalId: string): Promise<ProposalResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'proposal', worldId: this.worldId, principalId, proposalId }, { timeoutMs: this.#timeoutMs }));
  }

  async research(request: ResearchPageRequest): Promise<ResearchPageResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'research', worldId: this.worldId, ...request }, { timeoutMs: this.#timeoutMs }));
  }

  async invention(principalId: string, inventionId: string): Promise<InventionResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'invention', worldId: this.worldId, principalId, inventionId }, { timeoutMs: this.#timeoutMs }));
  }

  async definition(principalId: string, defId: string): Promise<DefinitionResponse | LinkFailure> {
    return (await requestViaPort(this.#dir, { op: 'definition', worldId: this.worldId, principalId, defId }, { timeoutMs: this.#timeoutMs }));
  }

  async intervalMs(): Promise<number | null> {
    const status = await statusViaPort(this.#dir, this.worldId, { timeoutMs: this.#timeoutMs });
    return status.code === 'OK' ? status.intervalMs : null;
  }
}
