import { H, INT64_MAX, isHex64, isId, isIntString, parseIntString } from '@mw/canon';
import { GEN_G1_DIGEST, GEN_G2_DIGEST } from './digests.ts';
import { InvalidParamsError } from './errors.ts';
import { G2_PARAMS_SCHEMA, validateG2Params } from './g2/params.ts';
import { LIMIT_FIELDS, hasExactKeys, isPlainObject, isSystemPrincipal } from './params-common.ts';
import type { G1Limits, G1Params, G2Params, WorldEnv, WorldParams } from './types.ts';

export { GEN_G1_DIGEST, RULES_R2V2_DIGEST, RULES_R2_DIGEST } from './digests.ts';
/** Schema name of the g1 Parameters (profile §4.1). */
export const PARAMS_SCHEMA = 'g1-params-v2';
export const CANON_VERSION = 'c1';
export const RNG_VERSION = 'r1';

/** Upper bound on width x height (profile §4.1). */
const MAX_CELLS = 65536n;

/** The fixed actors of generator g1. */
export const G1_ACTORS = ['A', 'B', 'G'] as const;

const PARAM_FIELDS = ['schema', 'width', 'height', 'resource', 'balances', 'lifespanEnd', 'principals', 'limits'];

/**
 * Validate a `g1-params-v2` object (profile §4.1). Every field is required;
 * nothing is defaulted. Throws InvalidParamsError.
 */
export function validateParams(v: unknown): G1Params {
  const bad = (msg: string): never => {
    throw new InvalidParamsError(`${PARAMS_SCHEMA}: ${msg}`);
  };
  if (!isPlainObject(v)) return bad('not an object');
  if (!hasExactKeys(v, PARAM_FIELDS)) return bad('unknown or missing field');
  if (v['schema'] !== PARAMS_SCHEMA) return bad(`schema must be "${PARAMS_SCHEMA}"`);
  if (!isIntString(v['width']) || BigInt(v['width']) < 2n) return bad('width must be an IntString >= 2');
  if (!isIntString(v['height']) || BigInt(v['height']) < 1n) return bad('height must be an IntString >= 1');
  if (BigInt(v['width']) * BigInt(v['height']) > MAX_CELLS) return bad('width x height must not exceed 65536');
  if (!isId(v['resource'])) return bad('resource must be an Id');
  const balances = v['balances'];
  if (!isPlainObject(balances) || !hasExactKeys(balances, G1_ACTORS)) return bad('balances keys must be exactly A, B, G');
  let total = 0n;
  for (const a of G1_ACTORS) {
    const qty = balances[a];
    if (!isIntString(qty)) return bad(`balances.${a} must be an IntString`);
    total += BigInt(qty);
  }
  if (total > INT64_MAX) return bad('the sum of balances must not exceed 2^63-1');
  const lifespanEnd = v['lifespanEnd'];
  if (!isIntString(lifespanEnd) || BigInt(lifespanEnd) < 1n) return bad('lifespanEnd must be an IntString >= 1');
  const principals = v['principals'];
  if (!isPlainObject(principals)) return bad('principals must be an object');
  for (const p of Object.keys(principals)) {
    if (!isId(p)) return bad('principal ids must be Ids');
    if (isSystemPrincipal(p)) return bad('principal ids starting with "sys/" are reserved');
    const actors = principals[p];
    if (!Array.isArray(actors) || actors.length === 0) return bad(`principals.${p} must be a non-empty array`);
    const seen = new Set<string>();
    for (const a of actors as unknown[]) {
      if (typeof a !== 'string' || !(G1_ACTORS as readonly string[]).includes(a)) {
        return bad(`principals.${p} must be a subset of A, B, G`);
      }
      if (seen.has(a)) return bad(`principals.${p} contains a duplicate`);
      seen.add(a);
    }
  }
  const limits = v['limits'];
  if (!isPlainObject(limits) || !hasExactKeys(limits, LIMIT_FIELDS)) return bad('limits has unknown or missing fields');
  for (const f of LIMIT_FIELDS) {
    const limit = limits[f];
    if (!isIntString(limit) || BigInt(limit) < 1n) return bad(`limits.${f} must be an IntString >= 1`);
  }
  return v as G1Params;
}

/**
 * Validate the Parameters of any implemented generator, chosen by `schema`:
 * `g2-params-v2` (phase1-rules-m2 §2) or, for anything else, `g1-params-v2`
 * (profile §4.1, whose error messages are unchanged). Throws InvalidParamsError.
 */
export function validateWorldParams(v: unknown): WorldParams {
  if (isPlainObject(v) && v['schema'] === G2_PARAMS_SCHEMA) return validateG2Params(v);
  return validateParams(v);
}

/** True for (structurally claimed) g2 Parameters; the narrowing every dispatch uses. */
export function isG2Params(params: WorldParams): params is G2Params {
  return params.schema === G2_PARAMS_SCHEMA;
}

/** The digest of the generator that the Parameters belong to. */
export function genOfParams(params: WorldParams): string {
  return isG2Params(params) ? GEN_G2_DIGEST : GEN_G1_DIGEST;
}

export type ParsedLimits = { readonly [K in keyof G1Limits]: bigint };

type Derived = { readonly paramsDigest: string; readonly limits: ParsedLimits };

const derivedMemo = new WeakMap<WorldParams, Derived>();

function derive(params: WorldParams): Derived {
  let d = derivedMemo.get(params);
  if (d === undefined) {
    validateWorldParams(params);
    const limits: { -readonly [K in keyof G1Limits]?: bigint } = {};
    for (const f of LIMIT_FIELDS) limits[f] = parseIntString(params.limits[f]);
    d = { paramsDigest: H('params-v1', params), limits: limits as ParsedLimits };
    derivedMemo.set(params, d);
  }
  return d;
}

/** paramsDigest = H("params-v1", params). Validates the params. */
export function paramsDigestOf(params: WorldParams): string {
  return derive(params).paramsDigest;
}

/** The limits of validated params as integers. */
export function limitsOf(params: WorldParams): ParsedLimits {
  return derive(params).limits;
}

/** Validate the seed and params of an Env. Throws InvalidParamsError. */
export function validateEnv(env: WorldEnv): void {
  if (!isHex64(env.seed)) throw new InvalidParamsError('seed must be 64 lowercase hex characters');
  derive(env.params);
}
