import { GEN_G2_DIGEST, RULES_R14V2_DIGEST, RULES_R14_DIGEST } from '../digests.ts';
import { InvalidParamsError, InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { isG2Params } from '../params.ts';
import { clockOf, rulesRowOf } from '../records.ts';
import type { RuleSet } from '../registry.ts';
import { acceptWith } from '../r2/accept.ts';
import { advanceWith, inboxPlanOf, tickWith } from '../r2/tick.ts';
import type { OrderPlan, PhaseUnit, TickDialect, TickPhase } from '../r2/tick.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type { AcceptResult, G2Env, OrderRow, TickResult, WorldEnv } from '../types.ts';
import { r14SystemJobsAt } from './daily.ts';
import { MIND_ISSUER, thinkPhase } from './mind.ts';
import { firstDueTick, isRoutineOrder, orderEndedExp, routineAuthorized, routinePhase } from './muse.ts';
import { r14OpsAt } from './ops.ts';
import { validatePayloadR14 } from './schema.ts';
import { applyContractEnvelope, commandAllowed, contractAuthorized, contractPhase, contractPhaseNaive, inboxKindOf, isContractEnvelope, liveContractCountOf } from './contract.ts';
import type { EnvelopeExtension } from '../r2/accept.ts';
import type { ContractEnvelope, Payload, RowChange } from '../types.ts';
import { applyOrgEnvelope, isOrgEnvelope, orgAuthorized, orgBusy, orgInboxKindOf, orgPhase, orgPhaseNaive } from './org.ts';
import { applyResearchEnvelope, isResearchEnvelope, researchAuthorized, researchBusy, researchInboxKindOf, researchPhase } from './research.ts';

function g2Env(env: WorldEnv): G2Env {
  const params = env.params;
  if (!isG2Params(params)) throw new InvalidParamsError('rule bundle r14 interprets g2 worlds only');
  return { seed: env.seed, params, registry: env.registry };
}

/** A payload known to be a contract envelope. */
function asEnvelope(p: Payload): ContractEnvelope {
  if (!isContractEnvelope(p)) throw new InvariantError(`${p.schema} is not a contract envelope`);
  return p;
}

/** True for a mind order: issuer ["sys/mind", actorId] (phase1-rules-m2 §5). */
export function isMindOrder(order: OrderRow): boolean {
  return order.issuer[0] === MIND_ISSUER;
}

/**
 * Mind and routine orders keep their plan on the order row; their stage jobs
 * are orderId + "/" + stage (phase1-rules-m2 §5, phase2-rules-m1 §8).
 */
function planOf(reader: RowReader, order: OrderRow): OrderPlan {
  if (!isMindOrder(order) && !isRoutineOrder(order)) return inboxPlanOf(reader, order);
  if (order.plan === undefined) throw new InvariantError(`order ${order.orderId} has no plan`);
  return { plan: order.plan, jobIdOf: (stage) => `${order.orderId}/${stage.toString()}` };
}

/**
 * Step 2 of a stage job: a mind order needs its NPC to be internally controlled
 * (phase1-rules-m2 §5); a routine order needs the body's owner to have command
 * authority at T (phase2-rules-m1 §8); any other order, its issuer.
 */
function stageAuthorized(reader: RowReader, order: OrderRow, T: bigint): boolean {
  if (isMindOrder(order)) return reader.get('npc', order.actorId)?.controller === 'internal';
  if (isRoutineOrder(order)) return routineAuthorized(reader, order, T);
  // phase3-rules-m1b §2.2: "command", or "work" for a plan of labour
  return commandAllowed(reader, order.issuer[0], order.actorId, planOf(reader, order).plan, T);
}

const R14_DIALECT: TickDialect = {
  opsAt: (env, T, reader) => r14OpsAt(g2Env(env), T, reader),
  systemJobsAt: (env, T) => r14SystemJobsAt(g2Env(env), T),
  planOf,
  stageAuthorized,
  // phase2-rules-m1 §3: the NPCs' minds have a budget of their own
  pools: {
    poolOf: (job) => (job.issuer[0] === MIND_ISSUER ? 'mind' : 'principal'),
    mindBudget: (env) => g2Numbers(g2Env(env).params).mindBudget,
  },
  // phase2-rules-m1 §4.3: an order of an external body that ends is an experience
  orderEnded: orderEndedExp,
  // phase3-rules-m3 §11: after the daily job and the jobs, contracts → orgs → research → routines → thinks
  phases: phasesWith(contractPhase, orgPhase),
};

/**
 * The declared phases of an r14 tick after the jobs (phase3-rules-m3 §11), with the contract and organisation
 * phases given (the scheduled ones, or the naive ones of the tests).
 */
function phasesWith(
  contracts: (draft: StateDraft, env: G2Env, T: bigint) => readonly { readonly contractId: string; readonly changes: readonly RowChange[] }[],
  orgs: (draft: StateDraft, env: G2Env, T: bigint) => readonly PhaseUnit[],
): readonly TickPhase[] {
  return [
    // phase3-rules-m1 §5: one delta per contract that changed state, cause "sys/contract/" + contractId
    { name: 'contracts', kind: 'state', run: (draft, env, T) => contracts(draft, g2Env(env), T).map((u) => ({ id: `sys/contract/${u.contractId}`, changes: u.changes })) },
    // phase3-rules-m2 §6: one delta per organisation that changed state, cause "sys/org/" + orgId
    { name: 'orgs', kind: 'state', run: (draft, env, T) => orgs(draft, g2Env(env), T) },
    // phase3-rules-m3 §8.2: the review of the proposals due; control rows only (no delta, no tick budget)
    { name: 'research', kind: 'control', run: (draft, env, T) => { researchPhase(draft, g2Env(env), T); } },
    // phase2-rules-m1 §8: the routines
    { name: 'routines', kind: 'control', run: (draft, env, T, nextEnqueueSeq) => { routinePhase(draft, g2Env(env), T, nextEnqueueSeq); } },
    // phase1-rules-m2 §6: the NPCs' thinking
    { name: 'thinks', kind: 'control', run: (draft, env, T, nextEnqueueSeq) => { thinkPhase(draft, g2Env(env), T, rulesRowOf(draft).rules, nextEnqueueSeq); } },
  ];
}

/**
 * Acceptance under r14: the procedure of profile v2 §6.4, with WORK, CRAFT
 * (phase1-rules-m1 §6), SELL and BUY (phase1-rules-m3 §5) and SAY
 * (phase2-rules-m1 §6) among the ops, and `config-v1` (phase2-rules-m1 §7).
 */
export function acceptR14(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult {
  const n = g2Numbers(g2Env(env).params);
  const checks = {
    maxTradeQty: n.maxTradeQty,
    maxSpeechBytes: n.maxSpeechBytes,
    maxRoutineRuns: n.maxRoutineRuns,
    ticksPerStep: n.ticksPerStep,
    maxParties: n.maxParties,
    maxTerms: n.maxTerms,
    maxTicks: n.maxTicks,
  };
  const E = BigInt(clockOf(state).tick) + 1n;
  const g2 = g2Env(env);
  // phase3-rules-m1 §4, phase3-rules-m2 §5 and phase3-rules-m3 §8: the contract, organisation and research envelopes
  const envelopes: EnvelopeExtension = {
    handles: (p) => isContractEnvelope(p) || isOrgEnvelope(p) || isResearchEnvelope(p),
    actorOf: (p) => (isOrgEnvelope(p) || isResearchEnvelope(p) ? p.actor : asEnvelope(p).actor),
    authorized: (s, principalId, p, e) => {
      if (isOrgEnvelope(p)) return orgAuthorized(s, principalId, p, e);
      if (isResearchEnvelope(p)) return researchAuthorized(s, principalId, p, e);
      return contractAuthorized(s, principalId, asEnvelope(p), e);
    },
    // phase3-rules-m1 §4.1 step 4: offers and acceptances also count the principal's live contracts;
    // phase3-rules-m2 §5: founding and joining count its live affiliations, proposals the organisation's open ones;
    // phase3-rules-m3 §8.1: proposals count the principal's live bodies' proposals under review
    busy: (s, principalId, p) => {
      if (isOrgEnvelope(p)) return orgBusy(s, principalId, p);
      if (isResearchEnvelope(p)) return researchBusy(s, principalId, p);
      return (p.schema === 'contract-v1' || p.schema === 'accept-v1') && BigInt(liveContractCountOf(s, principalId)) >= n.maxLivePerPrincipal;
    },
    busyDetail: (p) => {
      if (isOrgEnvelope(p)) return p.schema === 'org-propose-v1' ? 'orgMaxOpenProposals reached' : 'orgMaxPerPrincipal reached';
      if (isResearchEnvelope(p)) return 'maxOpenInventions reached';
      return 'maxLivePerPrincipal reached';
    },
    kind: (p) => {
      if (isOrgEnvelope(p)) return orgInboxKindOf(p);
      if (isResearchEnvelope(p)) return researchInboxKindOf(p);
      return inboxKindOf(asEnvelope(p));
    },
    apply: (draft, principalId, p, tick) => {
      if (isOrgEnvelope(p)) applyOrgEnvelope(draft, principalId, p, tick);
      else if (isResearchEnvelope(p)) applyResearchEnvelope(draft, g2, principalId, p, tick);
      else applyContractEnvelope(draft, principalId, asEnvelope(p), tick);
    },
    commandAuthorized: (s, principalId, p, e) => commandAllowed(s, principalId, p.actor, p.plan, e),
  };
  return acceptWith((v, limits) => validatePayloadR14(v, limits, checks, E), state, env, principalId, rawBody, (s, actorId, e) => firstDueTick(s, actorId, e), envelopes);
}

/**
 * A tick under r14: profile v2 §7 with the daily system job first in a
 * day-start tick (phase1-rules-m1 §7, phase1-rules-m2 §4, phase1-rules-m3 §6),
 * mind and routine orders among the orders (phase1-rules-m2 §5,
 * phase2-rules-m1 §8), split budgets (phase2-rules-m1 §3), the r14 op semantics,
 * experience items (phase2-rules-m1 §4.3), and the routine phase and think
 * phase before the commit (phase2-rules-m1 §8, phase1-rules-m2 §6).
 */
export function tickR14(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R14_DIALECT, state, env);
}

/**
 * r14 with the contract and organisation phases run by the letter of their rules (every live contract and every
 * live organisation, every tick): the reference the schedules (phase3-rules-m1b §7, phase3-rules-m2 §6) are
 * tested against. Not registered; tests only.
 */
const R14_NAIVE_DIALECT: TickDialect = {
  ...R14_DIALECT,
  phases: phasesWith(contractPhaseNaive, orgPhaseNaive),
};

/** `tickR14` with the naive contract and organisation phases (tests only). */
export function tickR14Naive(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R14_NAIVE_DIALECT, state, env);
}

/** One r14 tick on an open draft without sealing a commit (simulation). */
export function advanceR14(draft: StateDraft, env: WorldEnv): void {
  advanceWith(R14_DIALECT, draft, env);
}

/** Rule bundle r14 version 1 (phase2-rules-m1 … phase3-rules-m3): the bundle g2 version 10 worlds are generated under. */
export const R14_RULES: RuleSet = Object.freeze({
  id: 'r14',
  version: '1',
  digest: RULES_R14_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR14,
  tick: tickR14,
  advance: advanceR14,
});

/**
 * Test-only alias: r14 version 2 (phase2-rules-m1 §1). Identical meaning under a
 * different digest; NOT part of `defaultRegistry()`. (The mind draw of §6.6 is
 * keyed by the active digest, so tie-breaks can differ under the alias.)
 */
export const R14V2_RULES: RuleSet = Object.freeze({
  id: 'r14',
  version: '2',
  digest: RULES_R14V2_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR14,
  tick: tickR14,
  advance: advanceR14,
});

