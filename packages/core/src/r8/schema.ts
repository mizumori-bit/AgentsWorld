import { canonicalBytes, decodeBase64Canonical, isId, isIntString, isWellFormedUtf8 } from '@mw/canon';
import type { CValue } from '@mw/canon';
import type { ParsedLimits } from '../params.ts';
import { hasExactFields, isCObject, validateOp, validatePayloadWith, validatePlan, validationFailure } from '../r2/schema.ts';
import type { OpValidator, Validation } from '../r2/schema.ts';
import type { Attention, ConfigV1, Op, Payload, Routine } from '../types.ts';

/** The recipes CRAFT knows (phase1-rules-m1 §6). */
export const R8_RECIPES = ['tools'] as const;

/**
 * A site reference of WORK: "x,y" with x and y canonical decimal IntStrings
 * (the key form of the `site` and `cell` tables; phase1-rules-m1 §10 ruling).
 */
export function isSiteRef(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const parts = v.split(',');
  return parts.length === 2 && isIntString(parts[0]) && isIntString(parts[1]);
}

/** The resources SELL and BUY admit (phase1-rules-m3 §5): not coin. */
export const R8_TRADED: readonly string[] = ['grain', 'ore', 'tools', 'wood'];

/** The Parameters the r8 acceptance checks need besides the limits. */
export type R8Checks = { readonly maxTradeQty: bigint; readonly maxSpeechBytes: bigint; readonly maxRoutineRuns: bigint };

/**
 * The text of a SAY (phase2-rules-m1 §6): canonical Base64 (RFC 4648 §4, padded,
 * no whitespace, re-encoding gives the same text) of 1 … maxSpeechBytes bytes of
 * well-formed UTF-8 (no overlong form, surrogate or value above U+10FFFF; NFC is
 * not required). Null when valid, else the detail.
 */
export function speechProblem(textB64: unknown, maxSpeechBytes: bigint): string | null {
  if (typeof textB64 !== 'string') return 'textB64 must be a string';
  const bytes = decodeBase64Canonical(textB64);
  if (bytes === null) return 'textB64 must be canonical Base64 (RFC 4648 §4, padded)';
  if (bytes.length < 1 || BigInt(bytes.length) > maxSpeechBytes) return 'the speech must be 1 .. maxSpeechBytes bytes';
  if (!isWellFormedUtf8(bytes)) return 'the speech must be well-formed UTF-8';
  return null;
}

/**
 * The ops of rule bundle r8: r2's MOVE and TRANSFER, WORK and CRAFT
 * (phase1-rules-m1 §6), SELL and BUY with a traded resource and 1 <= qty <=
 * maxTradeQty (phase1-rules-m3 §5), SAY (phase2-rules-m1 §6).
 */
export function validateOpR8(v: CValue, where: string, checks: Pick<R8Checks, 'maxTradeQty' | 'maxSpeechBytes'>): Validation<Op> {
  if (!isCObject(v)) return validationFailure(`${where}: op must be an object`);
  const kind = v['kind'];
  if (kind === 'SELL' || kind === 'BUY') {
    if (!hasExactFields(v, ['kind', 'resource', 'qty'])) return validationFailure(`${where}: ${kind} has unknown or missing fields`);
    const resource = v['resource'];
    if (typeof resource !== 'string' || !R8_TRADED.includes(resource)) return validationFailure(`${where}: resource must be grain, ore, tools or wood`);
    const qty = v['qty'];
    if (!isIntString(qty) || BigInt(qty) < 1n || BigInt(qty) > checks.maxTradeQty) return validationFailure(`${where}: qty must be an IntString in 1 .. maxTradeQty`);
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'WORK') {
    if (!hasExactFields(v, ['kind', 'site'])) return validationFailure(`${where}: WORK has unknown or missing fields`);
    if (!isSiteRef(v['site'])) return validationFailure(`${where}: site must be "x,y" in canonical decimal`);
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'CRAFT') {
    if (!hasExactFields(v, ['kind', 'recipe'])) return validationFailure(`${where}: CRAFT has unknown or missing fields`);
    if (!(R8_RECIPES as readonly CValue[]).includes(v['recipe'] ?? null)) return validationFailure(`${where}: unknown recipe`);
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'SAY') {
    if (!hasExactFields(v, ['kind', 'textB64'])) return validationFailure(`${where}: SAY has unknown or missing fields`);
    const problem = speechProblem(v['textB64'], checks.maxSpeechBytes);
    if (problem !== null) return validationFailure(`${where}: ${problem}`);
    return { ok: true, value: v as unknown as Op };
  }
  return validateOp(v, where);
}

const LEVELS: readonly CValue[] = ['low', 'notify', 'wake'];
const ATTENTION_FIELDS = ['daily', 'heard', 'hungerWake', 'orderDone', 'orderFailed', 'routineStopped'] as const;
const ROUTINE_FIELDS = ['plan', 'maxRuns', 'untilTick', 'stopIfHungerAtLeast'] as const;
const CONFIG_FIELDS: readonly string[] = ['schema', 'key', 'actor', 'attention', 'routine'];

/** An Attention (phase2-rules-m1 §4.1): all six fields, levels low / notify / wake, hungerWake an IntString >= 1. */
function validateAttention(v: CValue | undefined): Validation<Attention> {
  if (v === undefined || !isCObject(v) || !hasExactFields(v, ATTENTION_FIELDS)) return validationFailure('config-v1: attention must have exactly its six fields');
  for (const f of ATTENTION_FIELDS) {
    if (f === 'hungerWake') continue;
    if (!LEVELS.includes(v[f] ?? null)) return validationFailure(`config-v1: attention.${f} must be low, notify or wake`);
  }
  const hungerWake = v['hungerWake'];
  if (!isIntString(hungerWake) || BigInt(hungerWake) < 1n) return validationFailure('config-v1: attention.hungerWake must be an IntString >= 1');
  return { ok: true, value: v as unknown as Attention };
}

/**
 * A Routine (phase2-rules-m1 §7 step 1): its plan checked like a command's
 * (SAY included), 1 <= maxRuns <= maxRoutineRuns, untilTick > E,
 * stopIfHungerAtLeast >= 1.
 */
function validateRoutine(v: CValue | undefined, limits: ParsedLimits, opOf: OpValidator, maxRoutineRuns: bigint, E: bigint): Validation<Routine> {
  if (v === undefined || !isCObject(v) || !hasExactFields(v, ROUTINE_FIELDS)) return validationFailure('config-v1: routine has unknown or missing fields');
  const plan = validatePlan(v['plan'], limits, opOf, 'config-v1: routine');
  if (!plan.ok) return plan;
  const maxRuns = v['maxRuns'];
  if (!isIntString(maxRuns) || BigInt(maxRuns) < 1n || BigInt(maxRuns) > maxRoutineRuns) {
    return validationFailure('config-v1: routine.maxRuns must be an IntString in 1 .. maxRoutineRuns');
  }
  const untilTick = v['untilTick'];
  if (!isIntString(untilTick) || !(BigInt(untilTick) > E)) return validationFailure('config-v1: routine.untilTick must be an IntString after the eligible tick');
  const stop = v['stopIfHungerAtLeast'];
  if (!isIntString(stop) || BigInt(stop) < 1n) return validationFailure('config-v1: routine.stopIfHungerAtLeast must be an IntString >= 1');
  return { ok: true, value: v as unknown as Routine };
}

/** `config-v1` (phase2-rules-m1 §7): schema, key, actor and at least one of attention and routine (a Routine or null). */
function validateConfig(v: { readonly [k: string]: CValue }, limits: ParsedLimits, opOf: OpValidator, maxRoutineRuns: bigint, E: bigint): Validation<ConfigV1> {
  const keys = Object.keys(v);
  if (!keys.every((k) => CONFIG_FIELDS.includes(k)) || !['schema', 'key', 'actor'].every((k) => Object.hasOwn(v, k))) {
    return validationFailure('config-v1: unknown or missing fields');
  }
  const hasAttention = Object.hasOwn(v, 'attention');
  const hasRoutine = Object.hasOwn(v, 'routine');
  if (!hasAttention && !hasRoutine) return validationFailure('config-v1: needs attention or routine');
  if (!isId(v['key'])) return validationFailure('config-v1: key must be an Id');
  if (!isId(v['actor'])) return validationFailure('config-v1: actor must be an Id');
  if (hasAttention) {
    const attention = validateAttention(v['attention']);
    if (!attention.ok) return attention;
  }
  if (hasRoutine && v['routine'] !== null) {
    const routine = validateRoutine(v['routine'], limits, opOf, maxRoutineRuns, E);
    if (!routine.ok) return routine;
  }
  return { ok: true, value: v as unknown as ConfigV1 };
}

/**
 * Structural check of a body under r8 (profile v2 §6.4 step 1): `command-v1`
 * and `cancel-v2` with the r8 ops, and `config-v1` (phase2-rules-m1 §7), whose
 * routine must end after E, the tick the body would be eligible at.
 */
export function validatePayloadR8(v: CValue, limits: ParsedLimits, checks: R8Checks, E: bigint): Validation<Payload> {
  const opOf: OpValidator = (op, where) => validateOpR8(op, where, checks);
  if (isCObject(v) && v['schema'] === 'config-v1') {
    if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return validationFailure('body exceeds maxCommandBytes');
    return validateConfig(v, limits, opOf, checks.maxRoutineRuns, E);
  }
  return validatePayloadWith(v, limits, opOf);
}
