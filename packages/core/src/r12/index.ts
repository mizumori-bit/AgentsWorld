import { GEN_G2_DIGEST, RULES_R12V2_DIGEST, RULES_R12_DIGEST } from '../digests.ts';
import { InvalidParamsError, InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { isG2Params } from '../params.ts';
import { clockOf, rulesRowOf } from '../records.ts';
import type { RuleSet } from '../registry.ts';
import { acceptWith } from '../r2/accept.ts';
import { advanceWith, inboxPlanOf, tickWith } from '../r2/tick.ts';
import type { OrderPlan, TickDialect } from '../r2/tick.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type { AcceptResult, G2Env, OrderRow, TickResult, WorldEnv } from '../types.ts';
import { r12SystemJobsAt } from './daily.ts';
import { MIND_ISSUER, thinkPhase } from './mind.ts';
import { firstDueTick, isRoutineOrder, orderEndedExp, routineAuthorized, routinePhase } from './muse.ts';
import { r12OpsAt } from './ops.ts';
import { validatePayloadR12 } from './schema.ts';
import { applyContractEnvelope, commandAllowed, contractAuthorized, contractPhase, contractPhaseNaive, inboxKindOf, isContractEnvelope, liveContractCountOf } from './contract.ts';
import type { EnvelopeExtension } from '../r2/accept.ts';
import type { ContractEnvelope, Payload } from '../types.ts';

function g2Env(env: WorldEnv): G2Env {
  const params = env.params;
  if (!isG2Params(params)) throw new InvalidParamsError('rule bundle r12 interprets g2 worlds only');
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

const R12_DIALECT: TickDialect = {
  opsAt: (env, T, reader) => r12OpsAt(g2Env(env), T, reader),
  systemJobsAt: (env, T) => r12SystemJobsAt(g2Env(env), T),
  planOf,
  stageAuthorized,
  // phase2-rules-m1 §3: the NPCs' minds have a budget of their own
  pools: {
    poolOf: (job) => (job.issuer[0] === MIND_ISSUER ? 'mind' : 'principal'),
    mindBudget: (env) => g2Numbers(g2Env(env).params).mindBudget,
  },
  // phase2-rules-m1 §4.3: an order of an external body that ends is an experience
  orderEnded: orderEndedExp,
  // phase3-rules-m1 §5: the contracts, after the jobs and before the routines
  // each delta's cause is {jobId: "sys/contract/" + contractId, orderId: null, stage: null}
  stateUnits: (draft, env, T) => contractPhase(draft, g2Env(env), T).map((u) => ({ id: `sys/contract/${u.contractId}`, changes: u.changes })),
  // phase2-rules-m1 §8: the routines, then the think phase (phase1-rules-m2 §6)
  afterJobs: (draft, env, T, nextEnqueueSeq) => {
    routinePhase(draft, g2Env(env), T, nextEnqueueSeq);
    thinkPhase(draft, g2Env(env), T, rulesRowOf(draft).rules, nextEnqueueSeq);
  },
};

/**
 * Acceptance under r12: the procedure of profile v2 §6.4, with WORK, CRAFT
 * (phase1-rules-m1 §6), SELL and BUY (phase1-rules-m3 §5) and SAY
 * (phase2-rules-m1 §6) among the ops, and `config-v1` (phase2-rules-m1 §7).
 */
export function acceptR12(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult {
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
  const contracts: EnvelopeExtension = {
    handles: (p) => isContractEnvelope(p),
    actorOf: (p) => asEnvelope(p).actor,
    authorized: (s, principalId, p, e) => contractAuthorized(s, principalId, asEnvelope(p), e),
    // phase3-rules-m1 §4.1 step 4: offers and acceptances also count the principal's live contracts
    busy: (s, principalId, p) => (p.schema === 'contract-v1' || p.schema === 'accept-v1') && BigInt(liveContractCountOf(s, principalId)) >= n.maxLivePerPrincipal,
    kind: (p) => inboxKindOf(asEnvelope(p)),
    apply: (draft, principalId, p, tick) => {
      applyContractEnvelope(draft, principalId, asEnvelope(p), tick);
    },
    commandAuthorized: (s, principalId, p, e) => commandAllowed(s, principalId, p.actor, p.plan, e),
  };
  return acceptWith((v, limits) => validatePayloadR12(v, limits, checks, E), state, env, principalId, rawBody, (s, actorId, e) => firstDueTick(s, actorId, e), contracts);
}

/**
 * A tick under r12: profile v2 §7 with the daily system job first in a
 * day-start tick (phase1-rules-m1 §7, phase1-rules-m2 §4, phase1-rules-m3 §6),
 * mind and routine orders among the orders (phase1-rules-m2 §5,
 * phase2-rules-m1 §8), split budgets (phase2-rules-m1 §3), the r12 op semantics,
 * experience items (phase2-rules-m1 §4.3), and the routine phase and think
 * phase before the commit (phase2-rules-m1 §8, phase1-rules-m2 §6).
 */
export function tickR12(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R12_DIALECT, state, env);
}

/** r12 with the contract phase run by the letter of §5.3 (every live contract every tick): the reference the
 * schedule of phase3-rules-m1b §7 is tested against. Not registered; tests only. */
const R12_NAIVE_DIALECT: TickDialect = {
  ...R12_DIALECT,
  stateUnits: (draft, env, T) => contractPhaseNaive(draft, g2Env(env), T).map((u) => ({ id: `sys/contract/${u.contractId}`, changes: u.changes })),
};

/** `tickR12` with the naive contract phase (tests only). */
export function tickR12Naive(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R12_NAIVE_DIALECT, state, env);
}

/** One r12 tick on an open draft without sealing a commit (simulation). */
export function advanceR12(draft: StateDraft, env: WorldEnv): void {
  advanceWith(R12_DIALECT, draft, env);
}

/** Rule bundle r12 version 1 (phase2-rules-m1, phase2-rules-m3, phase2-rules-m4, phase3-rules-m1): the bundle g2 version 9 worlds are generated under. */
export const R12_RULES: RuleSet = Object.freeze({
  id: 'r12',
  version: '1',
  digest: RULES_R12_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR12,
  tick: tickR12,
  advance: advanceR12,
});

/**
 * Test-only alias: r12 version 2 (phase2-rules-m1 §1). Identical meaning under a
 * different digest; NOT part of `defaultRegistry()`. (The mind draw of §6.6 is
 * keyed by the active digest, so tie-breaks can differ under the alias.)
 */
export const R12V2_RULES: RuleSet = Object.freeze({
  id: 'r12',
  version: '2',
  digest: RULES_R12V2_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR12,
  tick: tickR12,
  advance: advanceR12,
});

