import { InvalidParamsError } from './errors.ts';
import { validateEnv, validateParams } from './params.ts';
import { R2V2_RULES, R2_RULES } from './r2/index.ts';
import { rulesRowOf } from './records.ts';
import { RuleRegistry } from './registry.ts';
import type { WorldState } from './state.ts';
import type { AcceptResult, Env, TickResult } from './types.ts';

/** A registry that knows rule bundle r2 version 1 only. */
export function defaultRegistry(): RuleRegistry {
  return new RuleRegistry([R2_RULES]);
}

/**
 * A registry for tests and reference tooling: r2 version 1 plus the test-only
 * alias r2 version 2 (profile §11.1). Never use it for a production world.
 */
export function testRegistry(): RuleRegistry {
  return new RuleRegistry([R2_RULES, R2V2_RULES]);
}

/** Validate seed and params and bundle them with a registry (default: r2 version 1 only). */
export function makeEnv(seed: string, params: unknown, registry: RuleRegistry = defaultRegistry()): Env {
  const env: Env = { seed, params: validateParams(params), registry };
  validateEnv(env);
  return env;
}

function principalString(principalId: unknown): string {
  if (typeof principalId !== 'string') throw new InvalidParamsError('principalId must be a string');
  return principalId;
}

/**
 * Accept one external unit (command-v1 or cancel-v2) under the rule bundle
 * currently active in `state`. Pure: `state` is not modified.
 * Throws UnsupportedVersionError when the active rules digest is not registered.
 */
export function accept(
  state: WorldState,
  env: Env,
  principalId: string,
  rawBody: Uint8Array | string,
): AcceptResult {
  return env.registry.get(rulesRowOf(state).rules).accept(state, env, principalString(principalId), rawBody);
}

/**
 * Advance the world by exactly one tick under the active rule bundle.
 * Pure: `state` is not modified.
 */
export function tick(state: WorldState, env: Env): TickResult {
  return env.registry.get(rulesRowOf(state).rules).tick(state, env);
}
