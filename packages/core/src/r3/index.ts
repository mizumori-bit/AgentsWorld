import { GEN_G2_DIGEST, RULES_R3V2_DIGEST, RULES_R3_DIGEST } from '../digests.ts';
import { InvalidParamsError } from '../errors.ts';
import { isG2Params } from '../params.ts';
import type { RuleSet } from '../registry.ts';
import { acceptWith } from '../r2/accept.ts';
import { tickWith } from '../r2/tick.ts';
import type { TickDialect } from '../r2/tick.ts';
import type { WorldState } from '../state.ts';
import type { AcceptResult, G2Env, TickResult, WorldEnv } from '../types.ts';
import { r3SystemJobsAt } from './daily.ts';
import { r3OpsAt } from './ops.ts';
import { validatePayloadR3 } from './schema.ts';

function g2Env(env: WorldEnv): G2Env {
  const params = env.params;
  if (!isG2Params(params)) throw new InvalidParamsError('rule bundle r3 interprets g2 worlds only');
  return { seed: env.seed, params, registry: env.registry };
}

const R3_DIALECT: TickDialect = {
  opsAt: (env, T) => r3OpsAt(g2Env(env), T),
  systemJobsAt: (env, T) => r3SystemJobsAt(g2Env(env), T),
};

/**
 * Acceptance under r3: the procedure of profile v2 §6.4 unchanged, with WORK
 * and CRAFT among the ops (phase1-rules-m1 §6).
 */
export function acceptR3(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult {
  return acceptWith(validatePayloadR3, state, env, principalId, rawBody);
}

/**
 * A tick under r3: profile v2 §7 with the daily system job first in a
 * day-start tick (phase1-rules-m1 §7) and the r3 op semantics (§5, §6).
 */
export function tickR3(state: WorldState, env: WorldEnv): TickResult {
  return tickWith(R3_DIALECT, state, env);
}

/** Rule bundle r3 version 1 (phase1-rules-m1): the bundle g2 worlds are generated under. */
export const R3_RULES: RuleSet = Object.freeze({
  id: 'r3',
  version: '1',
  digest: RULES_R3_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR3,
  tick: tickR3,
});

/**
 * Test-only alias: r3 version 2 (phase1-rules-m1 §1). Identical meaning under a
 * different digest; NOT part of `defaultRegistry()`.
 */
export const R3V2_RULES: RuleSet = Object.freeze({
  id: 'r3',
  version: '2',
  digest: RULES_R3V2_DIGEST,
  gen: GEN_G2_DIGEST,
  accept: acceptR3,
  tick: tickR3,
});
