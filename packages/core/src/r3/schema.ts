import { isIntString } from '@mw/canon';
import type { CValue } from '@mw/canon';
import type { ParsedLimits } from '../params.ts';
import { hasExactFields, isCObject, validateOp, validatePayloadWith, validationFailure } from '../r2/schema.ts';
import type { Validation } from '../r2/schema.ts';
import type { Op, Payload } from '../types.ts';

/** The recipes CRAFT knows in M1 (phase1-rules-m1 §6). */
export const R3_RECIPES = ['tools'] as const;

/**
 * A site reference of WORK: "x,y" with x and y canonical decimal IntStrings
 * (the key form of the `site` and `cell` tables). phase1-rules-m1 §6 says "Id
 * grammar", but an Id cannot hold a comma; the decimal pair is what the
 * sentence describes.
 */
export function isSiteRef(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const parts = v.split(',');
  return parts.length === 2 && isIntString(parts[0]) && isIntString(parts[1]);
}

/** The ops of rule bundle r3: r2's MOVE and TRANSFER plus WORK and CRAFT (phase1-rules-m1 §6). */
export function validateOpR3(v: CValue, where: string): Validation<Op> {
  if (!isCObject(v)) return validationFailure(`${where}: op must be an object`);
  const kind = v['kind'];
  if (kind === 'WORK') {
    if (!hasExactFields(v, ['kind', 'site'])) return validationFailure(`${where}: WORK has unknown or missing fields`);
    if (!isSiteRef(v['site'])) return validationFailure(`${where}: site must be "x,y" in canonical decimal`);
    return { ok: true, value: v as unknown as Op };
  }
  if (kind === 'CRAFT') {
    if (!hasExactFields(v, ['kind', 'recipe'])) return validationFailure(`${where}: CRAFT has unknown or missing fields`);
    if (!(R3_RECIPES as readonly CValue[]).includes(v['recipe'] ?? null)) return validationFailure(`${where}: unknown recipe`);
    return { ok: true, value: v as unknown as Op };
  }
  return validateOp(v, where);
}

/** Structural check of a body under r3 (profile v2 §6.4 step 1 with the r3 ops). */
export function validatePayloadR3(v: CValue, limits: ParsedLimits): Validation<Payload> {
  return validatePayloadWith(v, limits, validateOpR3);
}
