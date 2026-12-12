import { GEN_G2_DIGEST, RULES_R11V2_DIGEST, RULES_R11_DIGEST } from '../digests.ts';
import { InvalidParamsError, InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { isG2Params } from '../params.ts';
import { clockOf, rulesRowOf } from '../records.ts';
import type { RuleSet } from '../registry.ts';
import { acceptWith } from '../r2/accept.ts';
import { advanceWith, authorityStageCheck, inboxPlanOf, tickWith } from '../r2/tick.ts';
import type { OrderPlan, TickDialect } from '../r2/tick.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type { AcceptResult, G2Env, OrderRow, TickResult, WorldEnv } from '../types.ts';
import { r11SystemJobsAt } from './daily.ts';
import { MIND_ISSUER, thinkPhase } from './mind.ts';
import { firstDueTick, isRoutineOrder, orderEndedExp, routineAuthorized, routinePhase } from './muse.ts';
import { r11OpsAt } from './ops.ts';
import { validatePayloadR11 } from './schema.ts';
import { applyContractEnvelope, contractAuthorized, contractPhase, inboxKindOf, isContractEnvelope, liveContractCountOf } from './contract.ts';
import type { EnvelopeExtension } from '../r2/accept.ts';
import type { ContractEnvelope, Payload } from '../types.ts';

function g2Env(env: WorldEnv): G2Env {
  const params = env.params;
  if (!isG2Params(params)) throw new InvalidParamsError('rule bundle r11 interprets g2 worlds only');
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
  return authorityStageCheck(reader, order, T);
}

const R11_DIALECT: TickDialect = {
  opsAt: (env, T, reader) => r11OpsAt(g2Env(env), T, reader),
  systemJobsAt: (env, T) => r11SystemJobsAt(g2Env(env), T),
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
 * Acceptance under r11: the procedure of profile v2 §6.4, with WORK, CRAFT
 * (phase1-rules-m1 §6), SELL and BUY (phase1-rules-m3 §5) and SAY
 * (phase2-rules-m1 §6) among the ops, and `config-v1` (phase2-rules-m1 §7).
 */
export function acceptR11(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult {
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
  };
  return acceptWith((v, limits) => validatePayloadR11(v, limits, checks, E), state, env, principalId, rawBody, (s, actorId, e) => firstDueTick(s, actorId, e), contracts);
}

/**
 * A tick under r11: profile v2 §7 with the daily system job first in a
 * day-start tick (phase1-rules-m1 §7, phase1-rules-m2 §4, phase1-rules-m3 §6),
 * mind and routine orders among the orders (phase1-rules-m2 §5,
 * phase2-rules-m1 §8), split budgets (phase2-rules-m1 §3), the r11 op semantics,
 * experience items (phase2-rules-m1 §4.3), and the routine phase and think
 * phase before the commit (phase2-rules-m1 §8, phase1-rules-m2 §6).
 */
export function tickR11(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R11_DIALECT, state, env);
}

/** One r11 tick on an open draft without sealing a commit (simulation). */
export function advanceR11(draft: StateDraft, env: WorldEnv): void {
  advanceWith(R11_DIALECT, draft, env);
}

/** Rule bundle r11 version 1 (phase2-rules-m1, phase2-rules-m3, phase2-rules-m4, phase3-rules-m1): the bundle g2 version 9 worlds are generated under. */
export const R11_RULES: RuleSet = Object.freeze({
  id: 'r11',
  version: '1',
  digest: RULES_R11_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR11,
  tick: tickR11,
  advance: advanceR11,
});

/**
 * Test-only alias: r11 version 2 (phase2-rules-m1 §1). Identical meaning under a
 * different digest; NOT part of `defaultRegistry()`. (The mind draw of §6.6 is
 * keyed by the active digest, so tie-breaks can differ under the alias.)
 */
export const R11V2_RULES: RuleSet = Object.freeze({
  id: 'r11',
  version: '2',
  digest: RULES_R11V2_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR11,
  tick: tickR11,
  advance: advanceR11,
});

