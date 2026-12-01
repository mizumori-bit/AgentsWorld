import { GEN_G2_DIGEST, RULES_R4V2_DIGEST, RULES_R4_DIGEST } from '../digests.ts';
import { InvalidParamsError, InvariantError } from '../errors.ts';
import { isG2Params } from '../params.ts';
import { rulesRowOf } from '../records.ts';
import type { RuleSet } from '../registry.ts';
import { acceptWith } from '../r2/accept.ts';
import { advanceWith, authorityStageCheck, inboxPlanOf, tickWith } from '../r2/tick.ts';
import type { OrderPlan, TickDialect } from '../r2/tick.ts';
import type { RowReader, StateDraft, WorldState } from '../state.ts';
import type { AcceptResult, G2Env, OrderRow, TickResult, WorldEnv } from '../types.ts';
import { r4SystemJobsAt } from './daily.ts';
import { MIND_ISSUER, thinkPhase } from './mind.ts';
import { r4OpsAt } from './ops.ts';
import { validatePayloadR4 } from './schema.ts';

function g2Env(env: WorldEnv): G2Env {
  const params = env.params;
  if (!isG2Params(params)) throw new InvalidParamsError('rule bundle r4 interprets g2 worlds only');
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

const R4_DIALECT: TickDialect = {
  opsAt: (env, T, reader) => r4OpsAt(g2Env(env), T, reader),
  systemJobsAt: (env, T) => r4SystemJobsAt(g2Env(env), T),
  planOf,
  stageAuthorized,
  afterJobs: (draft, env, T, nextEnqueueSeq) => {
    thinkPhase(draft, g2Env(env), T, rulesRowOf(draft).rules, nextEnqueueSeq);
  },
};

/**
 * Acceptance under r4: the procedure of profile v2 §6.4 unchanged, with WORK
 * and CRAFT among the ops (phase1-rules-m1 §6).
 */
export function acceptR4(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult {
  return acceptWith(validatePayloadR4, state, env, principalId, rawBody);
}

/**
 * A tick under r4: profile v2 §7 with the daily system job first in a
 * day-start tick (phase1-rules-m1 §7, phase1-rules-m2 §4), mind orders among
 * the orders (§5), the r4 op semantics, and the think phase before the commit (§6).
 */
export function tickR4(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R4_DIALECT, state, env);
}

/** One r4 tick on an open draft without sealing a commit (simulation). */
export function advanceR4(draft: StateDraft, env: WorldEnv): void {
  advanceWith(R4_DIALECT, draft, env);
}

/** Rule bundle r4 version 1 (phase1-rules-m2): the bundle g2 version 2 worlds are generated under. */
export const R4_RULES: RuleSet = Object.freeze({
  id: 'r4',
  version: '1',
  digest: RULES_R4_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR4,
  tick: tickR4,
  advance: advanceR4,
});

/**
 * Test-only alias: r4 version 2 (phase1-rules-m2 §1). Identical meaning under a
 * different digest; NOT part of `defaultRegistry()`. (The mind draw of §6.6 is
 * keyed by the active digest, so tie-breaks can differ under the alias.)
 */
export const R4V2_RULES: RuleSet = Object.freeze({
  id: 'r4',
  version: '2',
  digest: RULES_R4V2_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR4,
  tick: tickR4,
  advance: advanceR4,
});

