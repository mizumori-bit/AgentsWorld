import { GEN_G2_DIGEST, RULES_R6V2_DIGEST, RULES_R6_DIGEST } from '../digests.ts';
import { InvalidParamsError, InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { isG2Params } from '../params.ts';
import { rulesRowOf } from '../records.ts';
import type { RuleSet } from '../registry.ts';
import { acceptWith } from '../r2/accept.ts';
import { advanceWith, authorityStageCheck, inboxPlanOf, tickWith } from '../r2/tick.ts';
import type { OrderPlan, TickDialect } from '../r2/tick.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type { AcceptResult, G2Env, OrderRow, TickResult, WorldEnv } from '../types.ts';
import { r6SystemJobsAt } from './daily.ts';
import { MIND_ISSUER, thinkPhase } from './mind.ts';
import { r6OpsAt } from './ops.ts';
import { validatePayloadR6 } from './schema.ts';

function g2Env(env: WorldEnv): G2Env {
  const params = env.params;
  if (!isG2Params(params)) throw new InvalidParamsError('rule bundle r6 interprets g2 worlds only');
  return { seed: env.seed, params, registry: env.registry };
}

/** True for a mind order: issuer ["sys/mind", actorId] (phase1-rules-m2 §5). */
export function isMindOrder(order: OrderRow): boolean {
  return order.issuer[0] === MIND_ISSUER;
}

/** Mind orders keep their plan on the order row; their stage jobs are orderId + "/" + stage (phase1-rules-m2 §5). */
function planOf(reader: RowReader, order: OrderRow): OrderPlan {
  if (!isMindOrder(order)) return inboxPlanOf(reader, order);
  if (order.plan === undefined) throw new InvariantError(`mind order ${order.orderId} has no plan`);
  return { plan: order.plan, jobIdOf: (stage) => `${order.orderId}/${stage.toString()}` };
}

/** Step 2 of a stage job: a mind order needs its NPC to be internally controlled (phase1-rules-m2 §5). */
function stageAuthorized(reader: RowReader, order: OrderRow, T: bigint): boolean {
  if (!isMindOrder(order)) return authorityStageCheck(reader, order, T);
  return reader.get('npc', order.actorId)?.controller === 'internal';
}

const R6_DIALECT: TickDialect = {
  opsAt: (env, T, reader) => r6OpsAt(g2Env(env), T, reader),
  systemJobsAt: (env, T) => r6SystemJobsAt(g2Env(env), T),
  planOf,
  stageAuthorized,
  afterJobs: (draft, env, T, nextEnqueueSeq) => {
    thinkPhase(draft, g2Env(env), T, rulesRowOf(draft).rules, nextEnqueueSeq);
  },
};

/**
 * Acceptance under r6: the procedure of profile v2 §6.4 unchanged, with WORK,
 * CRAFT (phase1-rules-m1 §6), SELL and BUY (phase1-rules-m3 §5) among the ops.
 */
export function acceptR6(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult {
  const maxTradeQty = g2Numbers(g2Env(env).params).maxTradeQty;
  return acceptWith((v, limits) => validatePayloadR6(v, limits, maxTradeQty), state, env, principalId, rawBody);
}

/**
 * A tick under r6: profile v2 §7 with the daily system job first in a
 * day-start tick (phase1-rules-m1 §7, phase1-rules-m2 §4, phase1-rules-m3 §6),
 * mind orders among the orders (phase1-rules-m2 §5), the r6 op semantics, and
 * the think phase before the commit (phase1-rules-m2 §6, phase1-rules-m3 §7).
 */
export function tickR6(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R6_DIALECT, state, env);
}

/** One r6 tick on an open draft without sealing a commit (simulation). */
export function advanceR6(draft: StateDraft, env: WorldEnv): void {
  advanceWith(R6_DIALECT, draft, env);
}

/** Rule bundle r6 version 1 (phase1-rules-m4): the bundle g2 version 4 worlds are generated under. */
export const R6_RULES: RuleSet = Object.freeze({
  id: 'r6',
  version: '1',
  digest: RULES_R6_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR6,
  tick: tickR6,
  advance: advanceR6,
});

/**
 * Test-only alias: r6 version 2 (phase1-rules-m4 §1). Identical meaning under a
 * different digest; NOT part of `defaultRegistry()`. (The mind draw of §6.6 is
 * keyed by the active digest, so tie-breaks can differ under the alias.)
 */
export const R6V2_RULES: RuleSet = Object.freeze({
  id: 'r6',
  version: '2',
  digest: RULES_R6V2_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR6,
  tick: tickR6,
  advance: advanceR6,
});

