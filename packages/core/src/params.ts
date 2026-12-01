import { H, INT64_MAX, isHex64, isId, isIntString, parseIntString } from '@mw/canon';
import { InvalidParamsError } from './errors.ts';
import type { Env, G1Limits, G1Params } from './types.ts';

/** genDigest = H("gen-v1", {"id":"g1","version":"2"}) — generator g1 version 2 (profile §3). */
export const GEN_G1_DIGEST: string = H('gen-v1', { id: 'g1', version: '2' });
/** rulesDigest = H("rules-v1", {"id":"r2","version":"1"}) — the rule bundle every world is generated under. */
export const RULES_R2_DIGEST: string = H('rules-v1', { id: 'r2', version: '1' });
/**
 * Test-only alias bundle: H("rules-v1", {"id":"r2","version":"2"}) (profile §11.1).
 * Same meaning as r2 version 1; registered only by tests and reference tooling.
 */
export const RULES_R2V2_DIGEST: string = H('rules-v1', { id: 'r2', version: '2' });
/** Schema name of the Parameters this build implements (profile §4.1). */
export const PARAMS_SCHEMA = 'g1-params-v2';
export const CANON_VERSION = 'c1';
export const RNG_VERSION = 'r1';

/** Upper bound on width x height (profile §4.1). */
const MAX_CELLS = 65536n;

/** The fixed actors of generator g1. */
export const G1_ACTORS = ['A', 'B', 'G'] as const;

const LIMIT_FIELDS = [
  'maxStages',
  'maxOpsPerStage',
  'maxSpanTicks',
  'maxCommandBytes',
  'rootBudget',
  'tickBudget',
  'maxLiveOrdersPerPrincipal',
  'maxAdmissionsPerPrincipalPerTick',
] as const;

const PARAM_FIELDS = ['schema', 'width', 'height', 'resource', 'balances', 'lifespanEnd', 'principals', 'limits'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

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

export type ParsedLimits = { readonly [K in keyof G1Limits]: bigint };

type Derived = { readonly paramsDigest: string; readonly limits: ParsedLimits };

const derivedMemo = new WeakMap<G1Params, Derived>();

function derive(params: G1Params): Derived {
  let d = derivedMemo.get(params);
  if (d === undefined) {
    validateParams(params);
    const limits: { -readonly [K in keyof G1Limits]?: bigint } = {};
    for (const f of LIMIT_FIELDS) limits[f] = parseIntString(params.limits[f]);
    d = { paramsDigest: H('params-v1', params), limits: limits as ParsedLimits };
    derivedMemo.set(params, d);
  }
  return d;
}

/** paramsDigest = H("params-v1", params). Validates the params. */
export function paramsDigestOf(params: G1Params): string {
  return derive(params).paramsDigest;
}

/** The limits of validated params as integers. */
export function limitsOf(params: G1Params): ParsedLimits {
  return derive(params).limits;
}

/** Validate the seed and params of an Env. Throws InvalidParamsError. */
export function validateEnv(env: Env): void {
  if (!isHex64(env.seed)) throw new InvalidParamsError('seed must be 64 lowercase hex characters');
  derive(env.params);
}
