import { canonicalBytes, isId, isIntString, isSignedIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import type { ParsedLimits } from '../params.ts';
import type { CancelV2, CommandV1, Op, Payload, Stage } from '../types.ts';

export type Validation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string };

function fail(detail: string): { readonly ok: false; readonly detail: string } {
  return { ok: false, detail };
}

function isObject(v: CValue | undefined): v is { readonly [k: string]: CValue } {
  return typeof v === 'object' && v !== null && !isArray(v);
}

function isArray(v: CValue | undefined): v is readonly CValue[] {
  return Array.isArray(v);
}

function hasExactKeys(o: { readonly [k: string]: CValue }, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

/**
 * cost(i) = 1 + |ops_i| + (i < n-1 ? 1 : 0) + (i == 0 ? Σ|ops_j| + n : 0)   (profile §6.3)
 */
export function stageCost(plan: readonly Stage[], index: number): bigint {
  const stage = plan[index];
  if (stage === undefined) throw new RangeError('stage index out of range');
  const n = BigInt(plan.length);
  let cost = 1n + BigInt(stage.ops.length);
  if (index < plan.length - 1) cost += 1n;
  if (index === 0) {
    let totalOps = 0n;
    for (const s of plan) totalOps += BigInt(s.ops.length);
    cost += totalOps + n;
  }
  return cost;
}

export function rootCost(plan: readonly Stage[]): bigint {
  let total = 0n;
  for (let i = 0; i < plan.length; i++) total += stageCost(plan, i);
  return total;
}

/** Cost of a cancel job. */
export const CANCEL_COST = 1n;

export function spanOf(plan: readonly Stage[]): bigint {
  let total = 0n;
  for (const s of plan) total += BigInt(s.after);
  return total;
}

/** Structural check of one op of a stage (`where` names its position for the detail). */
export type OpValidator = (v: CValue, where: string) => Validation<Op>;

/** The ops of rule bundle r2: MOVE and TRANSFER (profile §6.1). */
export function validateOp(v: CValue, where: string): Validation<Op> {
  if (!isObject(v)) return fail(`${where}: op must be an object`);
  const kind = v['kind'];
  if (kind === 'MOVE') {
    if (!hasExactKeys(v, ['kind', 'toX', 'toY'])) return fail(`${where}: MOVE has unknown or missing fields`);
    if (!isSignedIntString(v['toX']) || !isSignedIntString(v['toY'])) {
      return fail(`${where}: toX/toY must be SignedIntStrings`);
    }
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'TRANSFER') {
    if (!hasExactKeys(v, ['kind', 'to', 'resource', 'qty'])) {
      return fail(`${where}: TRANSFER has unknown or missing fields`);
    }
    if (!isId(v['to'])) return fail(`${where}: to must be an Id`);
    if (!isId(v['resource'])) return fail(`${where}: resource must be an Id`);
    const qty = v['qty'];
    if (!isIntString(qty)) return fail(`${where}: qty must be an IntString`);
    if (BigInt(qty) < 1n) return fail(`${where}: qty must be >= 1`);
    return { ok: true, value: v as unknown as Op };
  }
  return fail(`${where}: unknown op kind`);
}

function validateCommand(v: { readonly [k: string]: CValue }, limits: ParsedLimits, opOf: OpValidator): Validation<CommandV1> {
  if (!hasExactKeys(v, ['schema', 'key', 'actor', 'expiresTick', 'plan'])) {
    return fail('command-v1: unknown or missing fields');
  }
  if (!isId(v['key'])) return fail('command-v1: key must be an Id');
  if (!isId(v['actor'])) return fail('command-v1: actor must be an Id');
  if (!isIntString(v['expiresTick'])) return fail('command-v1: expiresTick must be an IntString');
  const plan = validatePlan(v['plan'], limits, opOf, 'command-v1');
  if (!plan.ok) return plan;
  return { ok: true, value: v as unknown as CommandV1 };
}

/**
 * The structural checks of a plan (profile v2 §6.4 step 1): 1 <= stages <=
 * maxStages, 1 <= ops <= maxOpsPerStage, after "0" first and >= 1 afterwards,
 * every op valid, span <= maxSpanTicks, rootCost <= rootBudget, cost(0) <=
 * tickBudget. `label` prefixes the details ("command-v1"; a routine's plan,
 * phase2-rules-m1 §7, is checked the same way).
 */
export function validatePlan(plan: CValue | undefined, limits: ParsedLimits, opOf: OpValidator, label: string): Validation<readonly Stage[]> {
  if (!isArray(plan)) return fail(`${label}: plan must be an array`);
  const n = BigInt(plan.length);
  if (n < 1n || n > limits.maxStages) return fail(`${label}: stage count out of range`);
  for (let i = 0; i < plan.length; i++) {
    const stage: CValue | undefined = plan[i];
    const where = `plan[${String(i)}]`;
    if (!isObject(stage)) return fail(`${where}: stage must be an object`);
    if (!hasExactKeys(stage, ['after', 'ops'])) return fail(`${where}: unknown or missing fields`);
    const after = stage['after'];
    if (!isIntString(after)) return fail(`${where}: after must be an IntString`);
    if (i === 0 ? after !== '0' : BigInt(after) < 1n) {
      return fail(`${where}: after must be "0" for the first stage and >= 1 afterwards`);
    }
    const ops = stage['ops'];
    if (!isArray(ops)) return fail(`${where}: ops must be an array`);
    const m = BigInt(ops.length);
    if (m < 1n || m > limits.maxOpsPerStage) return fail(`${where}: op count out of range`);
    for (let j = 0; j < ops.length; j++) {
      const op = opOf(ops[j] ?? null, `${where}.ops[${String(j)}]`);
      if (!op.ok) return op;
    }
  }
  const stages = plan as unknown as readonly Stage[];
  if (spanOf(stages) > limits.maxSpanTicks) return fail(`${label}: plan span exceeds maxSpanTicks`);
  if (rootCost(stages) > limits.rootBudget) return fail(`${label}: root cost exceeds rootBudget`);
  if (stageCost(stages, 0) > limits.tickBudget) return fail(`${label}: first stage cost exceeds tickBudget`);
  return { ok: true, value: stages };
}

function validateCancel(v: { readonly [k: string]: CValue }): Validation<CancelV2> {
  if (!hasExactKeys(v, ['schema', 'key', 'targetKey'])) return fail('cancel-v2: unknown or missing fields');
  if (!isId(v['key'])) return fail('cancel-v2: key must be an Id');
  if (!isId(v['targetKey'])) return fail('cancel-v2: targetKey must be an Id');
  return { ok: true, value: v as unknown as CancelV2 };
}

/**
 * Structural check of a strictly parsed body (profile §6.4 step 1): exact schema
 * match, size limit on C1(payload), and the command limits. The schemas are
 * `command-v1` and `cancel-v2`; `cancel-v1` is an unknown schema (profile §6.2).
 */
export function validatePayload(v: CValue, limits: ParsedLimits): Validation<Payload> {
  return validatePayloadWith(v, limits, validateOp);
}

/** A payload validator: `validatePayload` with the ops of a given bundle. */
export type PayloadValidator = (v: CValue, limits: ParsedLimits) => Validation<Payload>;

/** `validatePayload` with another op vocabulary (r3 adds WORK and CRAFT, phase1-rules-m1 §6). */
export function validatePayloadWith(v: CValue, limits: ParsedLimits, opOf: OpValidator): Validation<Payload> {
  if (!isObject(v)) return fail('body must be a JSON object');
  if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return fail('body exceeds maxCommandBytes');
  const schema = v['schema'];
  if (schema === 'command-v1') return validateCommand(v, limits, opOf);
  if (schema === 'cancel-v2') return validateCancel(v);
  return fail('unknown schema');
}

export { fail as validationFailure, hasExactKeys as hasExactFields, isObject as isCObject };
