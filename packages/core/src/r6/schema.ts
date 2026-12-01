import { isIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import type { ParsedLimits } from '../params.ts';
import { hasExactFields, isCObject, validateOp, validatePayloadWith, validationFailure } from '../r2/schema.ts';
import type { Validation } from '../r2/schema.ts';
import type { Op, Payload } from '../types.ts';

/** The recipes CRAFT knows (phase1-rules-m1 §6). */
export const R6_RECIPES = ['tools'] as const;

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
export const R6_TRADED: readonly string[] = ['grain', 'ore', 'tools', 'wood'];

/**
 * The ops of rule bundle r6: r2's MOVE and TRANSFER, WORK and CRAFT
 * (phase1-rules-m1 §6), SELL and BUY with a traded resource and 1 <= qty <=
 * maxTradeQty (phase1-rules-m3 §5).
 */
export function validateOpR6(v: CValue, where: string, maxTradeQty: bigint): Validation<Op> {
  if (!isCObject(v)) return validationFailure(`${where}: op must be an object`);
  const kind = v['kind'];
  if (kind === 'SELL' || kind === 'BUY') {
    if (!hasExactFields(v, ['kind', 'resource', 'qty'])) return validationFailure(`${where}: ${kind} has unknown or missing fields`);
    const resource = v['resource'];
    if (typeof resource !== 'string' || !R6_TRADED.includes(resource)) return validationFailure(`${where}: resource must be grain, ore, tools or wood`);
    const qty = v['qty'];
    if (!isIntString(qty) || BigInt(qty) < 1n || BigInt(qty) > maxTradeQty) return validationFailure(`${where}: qty must be an IntString in 1 .. maxTradeQty`);
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'WORK') {
    if (!hasExactFields(v, ['kind', 'site'])) return validationFailure(`${where}: WORK has unknown or missing fields`);
    if (!isSiteRef(v['site'])) return validationFailure(`${where}: site must be "x,y" in canonical decimal`);
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'CRAFT') {
    if (!hasExactFields(v, ['kind', 'recipe'])) return validationFailure(`${where}: CRAFT has unknown or missing fields`);
    if (!(R6_RECIPES as readonly CValue[]).includes(v['recipe'] ?? null)) return validationFailure(`${where}: unknown recipe`);
    return { ok: true, value: v as unknown as Op };
  }
  return validateOp(v, where);
}

/** Structural check of a body under r6 (profile v2 §6.4 step 1 with the r6 ops). */
export function validatePayloadR6(v: CValue, limits: ParsedLimits, maxTradeQty: bigint): Validation<Payload> {
  return validatePayloadWith(v, limits, (op, where) => validateOpR6(op, where, maxTradeQty));
}
