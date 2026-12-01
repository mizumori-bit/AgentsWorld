import { InvalidParamsError } from './errors.ts';
import { validateEnv, validateParams, validateWorldParams } from './params.ts';
import { R2V2_RULES, R2_RULES } from './r2/index.ts';
import { R3V2_RULES, R3_RULES } from './r3/index.ts';
import { rulesRowOf } from './records.ts';
import { RuleRegistry } from './registry.ts';
import type { WorldState } from './state.ts';
import type { AcceptResult, Env, TickResult, WorldEnv } from './types.ts';

/**
 * The default registry: per generator family the bundle its worlds are
 * generated under — r2 version 1 for g1, r3 version 1 for g2
 * (phase1-rules-m1 §9). The test-only aliases are not part of it.
 */
export function defaultRegistry(): RuleRegistry {
  return new RuleRegistry([R2_RULES, R3_RULES]);
}

/**
 * A registry for tests and reference tooling: the default bundles plus the
 * test-only aliases r2 version 2 (profile §11.1) and r3 version 2
 * (phase1-rules-m1 §1). Never use it for a production world.
 */
export function testRegistry(): RuleRegistry {
  return new RuleRegistry([R2_RULES, R2V2_RULES, R3_RULES, R3V2_RULES]);
}

/**
 * Validate seed and `g1-params-v2` params and bundle them with a registry
 * (default: `defaultRegistry()`). For a world of any generator use `makeWorldEnv`.
 */
export function makeEnv(seed: string, params: unknown, registry: RuleRegistry = defaultRegistry()): Env {
  const env: Env = { seed, params: validateParams(params), registry };
  validateEnv(env);
  return env;
}

/**
 * Validate seed and params of any implemented generator (chosen by
 * `params.schema`: `g1-params-v2` or `g2-params-v1`) and bundle them with a
 * registry (default: `defaultRegistry()`). Throws InvalidParamsError (stage
 * "params"); settlement placement is checked by `genesis`.
 */
export function makeWorldEnv(seed: string, params: unknown, registry: RuleRegistry = defaultRegistry()): WorldEnv {
  const env = { seed, params: validateWorldParams(params), registry } as WorldEnv;
  validateEnv(env);
  return env;
}

function principalString(principalId: unknown): string {
  if (typeof principalId !== 'string') throw new InvalidParamsError('principalId must be a string');
  return principalId;
}

/** The bundle that interprets `state` now: the active rules digest within the family of the world's generator. */
function activeRules(state: WorldState, env: WorldEnv): ReturnType<RuleRegistry['getFor']> {
  const rules = rulesRowOf(state);
  return env.registry.getFor(rules.gen, rules.rules);
}

/**
 * Accept one external unit (command-v1 or cancel-v2) under the rule bundle
 * currently active in `state`. Pure: `state` is not modified.
 * Throws UnsupportedVersionError when the active rules digest is not registered
 * for the world's generator.
 */
export function accept(
  state: WorldState,
  env: WorldEnv,
  principalId: string,
  rawBody: Uint8Array | string,
): AcceptResult {
  return activeRules(state, env).accept(state, env, principalString(principalId), rawBody);
}

/**
 * Advance the world by exactly one tick under the active rule bundle.
 * Pure: `state` is not modified.
 */
export function tick(state: WorldState, env: WorldEnv): TickResult {
  return activeRules(state, env).tick(state, env);
}
