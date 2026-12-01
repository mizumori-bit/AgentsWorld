import {
  CanonError,
  H,
  isHex64,
  isId,
  isIntString,
  isPrintableAscii,
  parseStrict,
  rawByteLengthExceeds,
  toIntString,
} from '@mw/canon';
import type { CValue } from '@mw/canon';
import { limitsOf } from './params.ts';
import { assertEnvMatches, clockOf, countersOf, sealCommit } from './records.ts';
import type { WorldState } from './state.ts';
import { DECISION_RESULT_TYPES, DECISION_STATUSES, DECISION_USES, NLI_VALUES } from './types.ts';
import type {
  AdoptResult,
  DecisionAdoptionV1,
  DecisionResultType,
  DecisionRow,
  WorldEnv,
} from './types.ts';

/** principalId recorded in the `input` of every `kind:"decision"` commit. */
export const DECISION_ROUTER_PRINCIPAL = 'sys/router';

/** inputDigest = H("decision-input-v1", input) */
export function decisionInputDigest(input: CValue): string {
  return H('decision-input-v1', input);
}

type Obj = { readonly [k: string]: CValue };

function isObject(v: CValue | undefined): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasExactKeys(o: Obj, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

function oneOf(v: CValue | undefined, allowed: readonly string[]): boolean {
  return typeof v === 'string' && allowed.includes(v);
}

const REQUEST_FIELDS = [
  'schemaVersion',
  'worldId',
  'requestId',
  'use',
  'role',
  'subject',
  'observedTick',
  'input',
  'inputDigest',
  'allowedResultType',
  'deadlineTick',
];
const RESULT_FIELDS = [
  'worldId',
  'requestId',
  'inputDigest',
  'providerId',
  'providerVersion',
  'policyVersion',
  'status',
  'resultType',
  'value',
  'evidenceRefs',
];

/** True when `value` has the type that `resultType` prescribes for a resolved result. */
export function isDecisionValue(resultType: DecisionResultType, value: CValue): boolean {
  switch (resultType) {
    case 'boolean':
      return value === true || value === false;
    case 'choice':
      return isId(value);
    case 'score':
      return isIntString(value);
    case 'nli':
      return oneOf(value, NLI_VALUES);
  }
}

/**
 * Where the first string or object key inside `v` that is not printable ASCII
 * (0x20..0x7E) sits, or null.
 */
function nonAsciiAt(v: CValue, path: string): string | null {
  if (typeof v === 'string') return isPrintableAscii(v) ? null : path;
  if (typeof v !== 'object' || v === null) return null;
  if (Array.isArray(v)) {
    const list = v as readonly CValue[];
    for (let i = 0; i < list.length; i++) {
      const at = nonAsciiAt(list[i] ?? null, `${path}[${String(i)}]`);
      if (at !== null) return at;
    }
    return null;
  }
  const obj = v as Obj;
  for (const k of Object.keys(obj)) {
    if (!isPrintableAscii(k)) return `an object key in ${path}`;
    const at = nonAsciiAt(obj[k] ?? null, `${path}.${k}`);
    if (at !== null) return at;
  }
  return null;
}

/**
 * Structural check of a strictly parsed `decision-adoption-v1` envelope
 * (profile §11.2 step 1): exact field sets, field types, the type of `value`,
 * and printable ASCII (0x20..0x7E, profile §11.2) for every string and
 * object key anywhere in the envelope, `request.input` included.
 * Returns a description of the first problem, or null.
 */
export function adoptionShapeProblem(v: CValue): string | null {
  // order inside step 1 (design ruling): strict parse (by the caller), ASCII scan, then schema and types
  const nonAscii = nonAsciiAt(v, 'envelope');
  if (nonAscii !== null) return `${nonAscii} is not printable ASCII (an adoption envelope admits only 0x20..0x7E, profile §11.2)`;
  return adoptionFieldProblem(v);
}

function adoptionFieldProblem(v: CValue): string | null {
  if (!isObject(v)) return 'body must be a JSON object';
  if (!hasExactKeys(v, ['schema', 'request', 'result'])) return 'unknown or missing fields';
  if (v['schema'] !== 'decision-adoption-v1') return 'unknown schema';

  const request = v['request'];
  if (!isObject(request) || !hasExactKeys(request, REQUEST_FIELDS)) return 'request: unknown or missing fields';
  if (request['schemaVersion'] !== '1') return 'request.schemaVersion must be "1"';
  for (const f of ['worldId', 'requestId', 'role', 'subject']) {
    if (!isId(request[f])) return `request.${f} must be an Id`;
  }
  if (!oneOf(request['use'], DECISION_USES)) return 'request.use is not a known use';
  if (!isIntString(request['observedTick'])) return 'request.observedTick must be an IntString';
  if (!isHex64(request['inputDigest'])) return 'request.inputDigest must be a Hex64';
  if (!oneOf(request['allowedResultType'], DECISION_RESULT_TYPES)) return 'request.allowedResultType is not a known result type';
  if (!isIntString(request['deadlineTick'])) return 'request.deadlineTick must be an IntString';

  const result = v['result'];
  if (!isObject(result) || !hasExactKeys(result, RESULT_FIELDS)) return 'result: unknown or missing fields';
  for (const f of ['worldId', 'requestId', 'providerId', 'providerVersion', 'policyVersion']) {
    if (!isId(result[f])) return `result.${f} must be an Id`;
  }
  if (!isHex64(result['inputDigest'])) return 'result.inputDigest must be a Hex64';
  if (!oneOf(result['status'], DECISION_STATUSES)) return 'result.status is not a known status';
  if (!oneOf(result['resultType'], DECISION_RESULT_TYPES)) return 'result.resultType is not a known result type';
  const refs = result['evidenceRefs'];
  if (!Array.isArray(refs) || !(refs as readonly CValue[]).every((r) => isId(r))) {
    return 'result.evidenceRefs must be an array of Ids';
  }
  const value = result['value'] ?? null;
  if (result['status'] === 'resolved') {
    if (!isDecisionValue(result['resultType'] as DecisionResultType, value)) {
      return 'result.value does not have the type of result.resultType';
    }
  } else if (value !== null) {
    return 'result.value must be null unless status is "resolved"';
  }
  return null;
}

/**
 * Adopt an external decision (profile §11.2). `worldId` comes from the trusted
 * caller (the engine's dedicated port), never from the body. Checks run in the
 * profile's order. A rejection records nothing; success adds one row to the
 * `decision` table and seals one `kind:"decision"` commit. Adoption never
 * causes a world effect: effects still arrive as `command-v1` and are checked
 * against the current state. Pure: `state` is not modified.
 */
export function adoptDecision(state: WorldState, env: WorldEnv, worldId: string, rawBody: Uint8Array | string): AdoptResult {
  assertEnvMatches(state, env);
  const limits = limitsOf(env.params);

  // 1. structure (including the printable-ASCII rule for every string of the envelope)
  if (rawByteLengthExceeds(rawBody, limits.maxCommandBytes)) {
    return { code: 'INVALID_DECLARATION', detail: 'raw body exceeds maxCommandBytes' };
  }
  let parsed: CValue;
  try {
    parsed = parseStrict(rawBody);
  } catch (e) {
    if (e instanceof CanonError) return { code: 'INVALID_DECLARATION', detail: e.message };
    throw e;
  }
  const problem = adoptionShapeProblem(parsed);
  if (problem !== null) return { code: 'INVALID_DECLARATION', detail: `decision-adoption-v1: ${problem}` };
  const envelope = parsed as unknown as DecisionAdoptionV1;
  const { request, result } = envelope;

  // 2. world attribution
  if (request.worldId !== worldId || result.worldId !== worldId) {
    return { code: 'NOT_AVAILABLE', detail: 'the decision does not belong to this world' };
  }

  // 3. correlation of request and result
  const t = BigInt(clockOf(state).tick);
  if (result.requestId !== request.requestId) return { code: 'DECISION_MISMATCH', detail: 'requestId does not correlate' };
  if (result.inputDigest !== request.inputDigest || request.inputDigest !== decisionInputDigest(request.input)) {
    return { code: 'DECISION_MISMATCH', detail: 'inputDigest does not correlate with the input' };
  }
  if (result.resultType !== request.allowedResultType) {
    return { code: 'DECISION_MISMATCH', detail: 'resultType is not the allowed result type' };
  }
  if (BigInt(request.observedTick) > t) return { code: 'DECISION_MISMATCH', detail: 'observedTick is in the future' };

  // 4. never applied twice, whatever the content
  if (state.get('decision', request.requestId) !== undefined) {
    return { code: 'DUPLICATE', detail: 'a decision for this requestId was already adopted' };
  }
  // 5. only resolved results are adoptable
  if (result.status !== 'resolved') return { code: 'NOT_ADOPTABLE', detail: `status is ${result.status}` };
  // 6. deadline: the decision must still be usable at the next tick
  if (t + 1n > BigInt(request.deadlineTick)) return { code: 'EXPIRED', detail: 'deadlineTick has passed' };

  // 7. adopt
  const tStr = toIntString(t);
  const row: DecisionRow = {
    requestId: request.requestId,
    use: request.use,
    role: request.role,
    subject: request.subject,
    inputDigest: request.inputDigest,
    resultType: result.resultType,
    providerId: result.providerId,
    providerVersion: result.providerVersion,
    policyVersion: result.policyVersion,
    value: result.value,
    evidenceRefs: result.evidenceRefs,
    observedTick: request.observedTick,
    deadlineTick: request.deadlineTick,
    adoptedAtTick: tStr,
  };
  const draft = state.edit();
  draft.put('decision', request.requestId, row);
  const sealed = sealCommit(state, draft, {
    kind: 'decision',
    tickBefore: tStr,
    tickAfter: tStr,
    cutoff: countersOf(state).acceptSeq,
    input: { principalId: DECISION_ROUTER_PRINCIPAL, payload: envelope as unknown as CValue },
    executed: [],
    deltas: [],
  });
  return { code: 'ADOPTED', state: sealed.state, commit: sealed.commit };
}
