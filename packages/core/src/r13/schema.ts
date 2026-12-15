import { canonicalBytes, decodeBase64Canonical, isId, isIntString, isWellFormedUtf8 } from '@mw/canon';
import type { CValue } from '@mw/canon';
import type { ParsedLimits } from '../params.ts';
import { hasExactFields, isCObject, validateOp, validatePayloadWith, validatePlan, validationFailure } from '../r2/schema.ts';
import type { OpValidator, Validation } from '../r2/schema.ts';
import type { AcceptV1, Attention, ConfigV1, ContractV1, FulfilV1, Op, OrgEnvelope, Payload, RevokeV1, Routine, Stage, Term, WithdrawV1 } from '../types.ts';

/** The recipes CRAFT knows (phase1-rules-m1 §6). */
export const R13_RECIPES = ['tools'] as const;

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
export const R13_TRADED: readonly string[] = ['grain', 'ore', 'tools', 'wood'];

/** The Parameters the r13 acceptance checks need besides the limits. */
export type R13Checks = {
  readonly maxTradeQty: bigint;
  readonly maxSpeechBytes: bigint;
  readonly maxRoutineRuns: bigint;
  readonly ticksPerStep: bigint;
  /** phase3-rules-m1 §2. */
  readonly maxParties: bigint;
  readonly maxTerms: bigint;
  readonly maxTicks: bigint;
};

/** The body ops (phase2-rules-m3 §3): MOVE, WORK and CRAFT (not SELL, BUY, TRANSFER or SAY). */
export const BODY_OPS: readonly string[] = ['MOVE', 'WORK', 'CRAFT'];

/**
 * The pace checks of a plan at acceptance (phase2-rules-m3 §3.4), after the structural checks of profile v2
 * §6.4 step 1: (1) at most one body op per stage; (2) a stage right after a stage with a MOVE has
 * after >= ticksPerStep. Null when the plan passes, else the detail (naming the stage).
 */
export function paceProblem(plan: readonly Stage[], ticksPerStep: bigint): string | null {
  for (let i = 0; i < plan.length; i++) {
    const stage = plan[i];
    if (stage === undefined) continue;
    if (stage.ops.filter((op) => BODY_OPS.includes(op.kind)).length > 1) return `plan[${String(i)}]: at most one MOVE, WORK or CRAFT per stage`;
    const previous = i >= 1 ? plan[i - 1] : undefined;
    if (previous !== undefined && previous.ops.some((op) => op.kind === 'MOVE') && BigInt(stage.after) < ticksPerStep) {
      return `plan[${String(i)}]: after must be >= ticksPerStep after a stage with a MOVE`;
    }
  }
  return null;
}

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
 * The ops of rule bundle r13: r2's MOVE and TRANSFER, WORK and CRAFT
 * (phase1-rules-m1 §6), SELL and BUY with a traded resource and 1 <= qty <=
 * maxTradeQty (phase1-rules-m3 §5), SAY (phase2-rules-m1 §6).
 */
export function validateOpR13(v: CValue, where: string, checks: Pick<R13Checks, 'maxTradeQty' | 'maxSpeechBytes'>): Validation<Op> {
  if (!isCObject(v)) return validationFailure(`${where}: op must be an object`);
  const kind = v['kind'];
  if (kind === 'SELL' || kind === 'BUY') {
    if (!hasExactFields(v, ['kind', 'resource', 'qty'])) return validationFailure(`${where}: ${kind} has unknown or missing fields`);
    const resource = v['resource'];
    if (typeof resource !== 'string' || !R13_TRADED.includes(resource)) return validationFailure(`${where}: resource must be grain, ore, tools or wood`);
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
    if (!(R13_RECIPES as readonly CValue[]).includes(v['recipe'] ?? null)) return validationFailure(`${where}: unknown recipe`);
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
// phase3-rules-m1 §7: seven fields, contract among them
const ATTENTION_FIELDS = ['contract', 'daily', 'heard', 'hungerWake', 'org', 'orderDone', 'orderFailed', 'routineStopped'] as const;
const ROUTINE_FIELDS = ['plan', 'maxRuns', 'untilTick', 'stopIfHungerAtLeast', 'everyTicks', 'stopAfterFailures'] as const;
const CONFIG_FIELDS: readonly string[] = ['schema', 'key', 'actor', 'attention', 'routine'];

/** An Attention (phase2-rules-m1 §4.1, phase3-rules-m1 §7): all seven fields, levels low / notify / wake, hungerWake an IntString >= 1. */
function validateAttention(v: CValue | undefined): Validation<Attention> {
  if (v === undefined || !isCObject(v) || !hasExactFields(v, ATTENTION_FIELDS)) return validationFailure('config-v1: attention must have exactly its eight fields');
  for (const f of ATTENTION_FIELDS) {
    if (f === 'hungerWake') continue;
    if (!LEVELS.includes(v[f] ?? null)) return validationFailure(`config-v1: attention.${f} must be low, notify or wake`);
  }
  const hungerWake = v['hungerWake'];
  if (!isIntString(hungerWake) || BigInt(hungerWake) < 1n) return validationFailure('config-v1: attention.hungerWake must be an IntString >= 1');
  return { ok: true, value: v as unknown as Attention };
}

/**
 * A Routine (phase2-rules-m1 §7 step 1, phase2-rules-m3 §5.1): its plan checked like a command's
 * (SAY included, and the pace checks of §3.4), 1 <= maxRuns <= maxRoutineRuns, untilTick > E,
 * stopIfHungerAtLeast >= 1, everyTicks >= 1, 1 <= stopAfterFailures <= maxRuns.
 */
function validateRoutine(v: CValue | undefined, limits: ParsedLimits, opOf: OpValidator, checks: R13Checks, E: bigint): Validation<Routine> {
  if (v === undefined || !isCObject(v) || !hasExactFields(v, ROUTINE_FIELDS)) return validationFailure('config-v1: routine has unknown or missing fields');
  const plan = validatePlan(v['plan'], limits, opOf, 'config-v1: routine');
  if (!plan.ok) return plan;
  const pace = paceProblem(plan.value, checks.ticksPerStep);
  if (pace !== null) return validationFailure(`config-v1: routine ${pace}`);
  const maxRoutineRuns = checks.maxRoutineRuns;
  const maxRuns = v['maxRuns'];
  if (!isIntString(maxRuns) || BigInt(maxRuns) < 1n || BigInt(maxRuns) > maxRoutineRuns) {
    return validationFailure('config-v1: routine.maxRuns must be an IntString in 1 .. maxRoutineRuns');
  }
  const untilTick = v['untilTick'];
  if (!isIntString(untilTick) || !(BigInt(untilTick) > E)) return validationFailure('config-v1: routine.untilTick must be an IntString after the eligible tick');
  const stop = v['stopIfHungerAtLeast'];
  if (!isIntString(stop) || BigInt(stop) < 1n) return validationFailure('config-v1: routine.stopIfHungerAtLeast must be an IntString >= 1');
  const every = v['everyTicks'];
  if (!isIntString(every) || BigInt(every) < 1n) return validationFailure('config-v1: routine.everyTicks must be an IntString >= 1');
  const failures = v['stopAfterFailures'];
  if (!isIntString(failures) || BigInt(failures) < 1n || BigInt(failures) > BigInt(maxRuns)) {
    return validationFailure('config-v1: routine.stopAfterFailures must be an IntString in 1 .. maxRuns');
  }
  return { ok: true, value: v as unknown as Routine };
}

/** `config-v1` (phase2-rules-m1 §7): schema, key, actor and at least one of attention and routine (a Routine or null). */
function validateConfig(v: { readonly [k: string]: CValue }, limits: ParsedLimits, opOf: OpValidator, checks: R13Checks, E: bigint): Validation<ConfigV1> {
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
    const routine = validateRoutine(v['routine'], limits, opOf, checks, E);
    if (!routine.ok) return routine;
  }
  return { ok: true, value: v as unknown as ConfigV1 };
}

/**
 * Structural check of a body under r13 (profile v2 §6.4 step 1): `command-v1`
 * and `cancel-v2` with the r13 ops, and `config-v1` (phase2-rules-m1 §7), whose
 * routine must end after E, the tick the body would be eligible at.
 */
export function validatePayloadR13(v: CValue, limits: ParsedLimits, checks: R13Checks, E: bigint): Validation<Payload> {
  const opOf: OpValidator = (op, where) => validateOpR13(op, where, checks);
  if (isCObject(v) && v['schema'] === 'config-v1') {
    if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return validationFailure('body exceeds maxCommandBytes');
    return validateConfig(v, limits, opOf, checks, E);
  }
  // phase3-rules-m1 §4: the contract envelopes
  if (isCObject(v) && typeof v['schema'] === 'string' && CONTRACT_SCHEMAS.includes(v['schema'])) {
    if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return validationFailure('body exceeds maxCommandBytes');
    return validateContractEnvelope(v, checks, E);
  }
  // phase3-rules-m2 §5: the organisation envelopes
  if (isCObject(v) && typeof v['schema'] === 'string' && ORG_SCHEMAS.includes(v['schema'])) {
    if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return validationFailure('body exceeds maxCommandBytes');
    return validateOrgEnvelope(v, checks, E);
  }
  const payload = validatePayloadWith(v, limits, opOf);
  // r13: the pace checks of a command's plan (phase2-rules-m3 §3.4)
  if (payload.ok && payload.value.schema === 'command-v1') {
    const pace = paceProblem(payload.value.plan, checks.ticksPerStep);
    if (pace !== null) return validationFailure(`command-v1: ${pace}`);
  }
  return payload;
}

// ---------------------------------------------------------------------------
// The contract envelopes (phase3-rules-m1 §4)
// ---------------------------------------------------------------------------

/** The schemas of phase3-rules-m1 §4. */
export const CONTRACT_SCHEMAS: readonly string[] = ['contract-v1', 'accept-v1', 'fulfil-v1', 'revoke-v1', 'withdraw-v1'];
/** The resources of a contract term (phase3-rules-m1 §4.1). */
export const CONTRACT_RESOURCES: readonly string[] = ['coin', 'grain', 'ore', 'tools', 'wood'];
const GRANT_OPS: readonly string[] = ['cancel', 'command', 'work'];
const TERM_FIELDS: { readonly [kind: string]: readonly string[] } = {
  deposit: ['kind', 'party', 'resource', 'qty'],
  deliver: ['kind', 'party', 'resource', 'qty', 'within'],
  // r13 (phase3-rules-m1b §3.1, §9): onBreach is required, like onDelivery
  pay: ['kind', 'to', 'resource', 'qty', 'after', 'onDelivery', 'onBreach'],
  grant: ['kind', 'from', 'to', 'ops', 'after', 'until'],
};

// The details of a structural refusal name the term and the rule it breaks, from the requester's own input and
// the world's Parameters only (phase3-rules-m1b §7, v2 §8.3), so that a Muse can mend its offer alone.

/** Why `v` is not an IntString in lo .. hi (hi: the Parameter `hiName`), or null when it is. */
function rangeProblem(v: CValue | undefined, name: string, lo: bigint, hi?: { readonly name: string; readonly value: bigint }): string | null {
  if (!isIntString(v)) return `${name} must be an IntString`;
  if (BigInt(v) < lo) return `${name} must be at least ${lo.toString()}`;
  if (hi !== undefined && BigInt(v) > hi.value) return `${name} ${v} exceeds ${hi.name} ${hi.value.toString()}`;
  return null;
}

/** One term of contract-v1 (phase3-rules-m1 §4.2, phase3-rules-m1b §2.3, §3.1), its references checked against the parties. */
function validateTerm(t: CValue, where: string, parties: readonly string[], checks: R13Checks): Validation<Term> {
  if (!isCObject(t)) return validationFailure(`${where}: a term must be an object`);
  const kind = t['kind'];
  const fields = typeof kind === 'string' && Object.hasOwn(TERM_FIELDS, kind) ? TERM_FIELDS[kind] : undefined;
  if (fields === undefined) return validationFailure(`${where}: kind must be deposit, deliver, pay or grant`);
  if (!hasExactFields(t, fields)) return validationFailure(`${where}: a ${kind as string} term has exactly the fields ${fields.join(', ')}`);
  const isParty = (x: CValue | undefined): boolean => typeof x === 'string' && parties.includes(x);
  const maxTicks = { name: 'maxTicks', value: checks.maxTicks };
  if (kind === 'grant') {
    if (!isParty(t['from'])) return validationFailure(`${where}: from must be one of the parties`);
    if (!isParty(t['to'])) return validationFailure(`${where}: to must be one of the parties`);
    if (t['from'] === t['to']) return validationFailure(`${where}: from and to must differ`);
    const ops = t['ops'];
    if (!Array.isArray(ops) || ops.length < 1 || !ops.every((op) => typeof op === 'string' && GRANT_OPS.includes(op))) {
      return validationFailure(`${where}: ops must be a non-empty subset of ["cancel","command","work"]`);
    }
    for (let i = 1; i < ops.length; i++) if (!((ops[i - 1] as string) < (ops[i] as string))) return validationFailure(`${where}: ops must be in byte order without duplicates`);
    const range = rangeProblem(t['after'], 'after', 0n, maxTicks) ?? rangeProblem(t['until'], 'until', 0n, maxTicks);
    if (range !== null) return validationFailure(`${where}: ${range}`);
    if (!(BigInt(t['after'] as string) < BigInt(t['until'] as string))) return validationFailure(`${where}: after must be less than until`);
    return { ok: true, value: t as unknown as Term };
  }
  const who = kind === 'pay' ? 'to' : 'party';
  if (!isParty(t[who])) return validationFailure(`${where}: ${who} must be one of the parties`);
  const resource = t['resource'];
  if (typeof resource !== 'string' || !CONTRACT_RESOURCES.includes(resource)) return validationFailure(`${where}: resource must be coin, grain, ore, tools or wood`);
  const qty = rangeProblem(t['qty'], 'qty', 1n);
  if (qty !== null) return validationFailure(`${where}: ${qty}`);
  if (kind === 'deliver') {
    const within = rangeProblem(t['within'], 'within', 1n, maxTicks);
    if (within !== null) return validationFailure(`${where}: ${within}`);
  }
  if (kind === 'pay') {
    const after = rangeProblem(t['after'], 'after', 0n, maxTicks);
    if (after !== null) return validationFailure(`${where}: ${after}`);
    const onDelivery = t['onDelivery'];
    const onBreach = t['onBreach'];
    if (onDelivery !== null && !isIntString(onDelivery)) return validationFailure(`${where}: onDelivery must be null or the number of a deliver term`);
    if (onBreach !== null && !isIntString(onBreach)) return validationFailure(`${where}: onBreach must be null or the number of a deliver term`);
    if (onDelivery !== null && onBreach !== null) return validationFailure(`${where}: onDelivery and onBreach cannot both be set`);
    if ((onDelivery !== null || onBreach !== null) && t['after'] !== '0') {
      return validationFailure(`${where}: a pay on ${onDelivery !== null ? 'delivery' : 'breach'} must have after "0"`);
    }
  }
  return { ok: true, value: t as unknown as Term };
}

/**
 * contract-v1 (phase3-rules-m1 §4.2 structure, phase3-rules-m1b §3.1): 2 <= |parties| <= maxParties without
 * duplicates, actor among them; 1 <= |terms| <= maxTerms; E <= acceptBy <= E + maxTicks; every term well formed;
 * onDelivery and onBreach name a deliver term; and the conservation of every resource.
 */
function validateContract(v: { readonly [k: string]: CValue }, checks: R13Checks, E: bigint): Validation<ContractV1> {
  if (!hasExactFields(v, ['schema', 'key', 'actor', 'parties', 'acceptBy', 'terms'])) return validationFailure('contract-v1: exactly the fields schema, key, actor, parties, acceptBy, terms');
  if (!isId(v['key'])) return validationFailure('contract-v1: key must be an Id');
  if (!isId(v['actor'])) return validationFailure('contract-v1: actor must be an Id');
  const parties = v['parties'];
  if (!Array.isArray(parties) || !parties.every((p) => isId(p))) return validationFailure('contract-v1: parties must be an array of Ids');
  const names = parties as readonly string[];
  if (BigInt(names.length) < 2n || BigInt(names.length) > checks.maxParties) {
    return validationFailure(`contract-v1: parties: ${String(names.length)} given, 2 .. maxParties ${checks.maxParties.toString()} allowed`);
  }
  if (new Set(names).size !== names.length) return validationFailure('contract-v1: parties must not repeat');
  if (!names.includes(v['actor'])) return validationFailure('contract-v1: actor must be one of the parties');
  const acceptBy = v['acceptBy'];
  if (!isIntString(acceptBy)) return validationFailure('contract-v1: acceptBy must be an IntString');
  if (BigInt(acceptBy) < E) return validationFailure(`contract-v1: acceptBy ${acceptBy} is before the next tick ${E.toString()}`);
  if (BigInt(acceptBy) > E + checks.maxTicks) return validationFailure(`contract-v1: acceptBy ${acceptBy} is more than maxTicks ${checks.maxTicks.toString()} after the next tick ${E.toString()}`);
  const terms = v['terms'];
  if (!Array.isArray(terms)) return validationFailure('contract-v1: terms must be an array');
  if (BigInt(terms.length) < 1n || BigInt(terms.length) > checks.maxTerms) {
    return validationFailure(`contract-v1: terms: ${String(terms.length)} given, 1 .. maxTerms ${checks.maxTerms.toString()} allowed`);
  }
  const checked: Term[] = [];
  for (let i = 0; i < terms.length; i++) {
    const term = validateTerm(terms[i] as CValue, `contract-v1: terms[${String(i)}]`, names, checks);
    if (!term.ok) return term;
    checked.push(term.value);
  }
  // onDelivery and onBreach name a deliver term (0-based)
  for (let i = 0; i < checked.length; i++) {
    const t = checked[i];
    if (t?.kind !== 'pay') continue;
    for (const [field, ref] of [['onDelivery', t.onDelivery], ['onBreach', t.onBreach]] as const) {
      if (ref === null) continue;
      const index = BigInt(ref);
      const target = checked.find((_, j) => BigInt(j) === index);
      if (target === undefined) return validationFailure(`contract-v1: terms[${String(i)}]: ${field} names terms[${ref}], which does not exist`);
      if (target.kind !== 'deliver') return validationFailure(`contract-v1: terms[${String(i)}]: ${field} names terms[${ref}], a ${target.kind} term, not a deliver term`);
    }
  }
  // conservation (phase3-rules-m1 §4.2, phase3-rules-m1b §3.1): Σ pay ≤ Σ deposit + Σ deliver, and
  // Σ pay with onDelivery and onBreach both null ≤ Σ deposit, per resource
  for (const r of CONTRACT_RESOURCES) {
    let pay = 0n;
    let payFree = 0n;
    let deposit = 0n;
    let deliver = 0n;
    for (const t of checked) {
      if (t.kind === 'grant' || t.resource !== r) continue;
      const q = BigInt(t.qty);
      if (t.kind === 'pay') {
        pay += q;
        if (t.onDelivery === null && t.onBreach === null) payFree += q;
      } else if (t.kind === 'deposit') deposit += q;
      else deliver += q;
    }
    if (pay > deposit + deliver) {
      return validationFailure(`contract-v1: conservation: ${r} pays ${pay.toString()} > deposits ${deposit.toString()} + delivers ${deliver.toString()}`);
    }
    if (payFree > deposit) {
      return validationFailure(`contract-v1: conservation: ${r} pays without onDelivery or onBreach ${payFree.toString()} > deposits ${deposit.toString()}`);
    }
  }
  return { ok: true, value: v as unknown as ContractV1 };
}

/** accept-v1, fulfil-v1, revoke-v1, withdraw-v1, or contract-v1 (phase3-rules-m1 §4). */
function validateContractEnvelope(v: { readonly [k: string]: CValue }, checks: R13Checks, E: bigint): Validation<Payload> {
  const schema = v['schema'] as string;
  if (schema === 'contract-v1') return validateContract(v, checks, E);
  const withTerm = schema === 'fulfil-v1' || schema === 'revoke-v1';
  const fields = withTerm ? ['schema', 'key', 'actor', 'contract', 'term'] : ['schema', 'key', 'actor', 'contract'];
  if (!hasExactFields(v, fields)) return validationFailure(`${schema}: unknown or missing fields`);
  if (!isId(v['key'])) return validationFailure(`${schema}: key must be an Id`);
  if (!isId(v['actor'])) return validationFailure(`${schema}: actor must be an Id`);
  if (!isId(v['contract'])) return validationFailure(`${schema}: contract must be an Id`);
  if (withTerm && !isIntString(v['term'])) return validationFailure(`${schema}: term must be an IntString`);
  return { ok: true, value: v as unknown as AcceptV1 | FulfilV1 | RevokeV1 | WithdrawV1 };
}

// ---------------------------------------------------------------------------
// The organisation envelopes (phase3-rules-m2 §5)
// ---------------------------------------------------------------------------

/** The schemas of phase3-rules-m2 §5. */
export const ORG_SCHEMAS: readonly string[] = ['org-found-v1', 'org-propose-v1', 'org-vote-v1', 'org-join-v1', 'org-leave-v1', 'org-decline-v1'];
/** The largest organisation name, in UTF-8 bytes (phase3-rules-m2 §2 orgMaxNameBytes). */
export const ORG_MAX_NAME_BYTES = 64n;

/** Why a charter is malformed (phase3-rules-m2 §5.2), or null. */
function charterProblem(decision: CValue | undefined, votingTicks: CValue | undefined, checks: R13Checks): string | null {
  if (decision !== 'head' && decision !== 'majority') return 'decision must be "head" or "majority"';
  return rangeProblem(votingTicks, 'votingTicks', 1n, { name: 'maxTicks', value: checks.maxTicks });
}

/** One proposal's action (phase3-rules-m2 §5.3); `org` is the proposing organisation (the offerer of an offer). */
function actionProblem(a: CValue | undefined, org: string, key: string, checks: R13Checks, E: bigint): string | null {
  if (a === undefined || !isCObject(a)) return 'action must be an object';
  const fields: { readonly [kind: string]: readonly string[] } = {
    pay: ['kind', 'to', 'resource', 'qty'],
    admit: ['kind', 'actor'],
    expel: ['kind', 'actor'],
    wage: ['kind', 'to', 'resource', 'qty', 'everyTicks', 'untilTick'],
    stopWage: ['kind', 'wageId'],
    charter: ['kind', 'decision', 'votingTicks'],
    head: ['kind', 'actor'],
    dissolve: ['kind'],
    offer: ['kind', 'contract'],
    accept: ['kind', 'contract'],
    fulfil: ['kind', 'contract', 'term'],
    withdraw: ['kind', 'contract'],
  };
  const kind = a['kind'];
  const want = typeof kind === 'string' && Object.hasOwn(fields, kind) ? fields[kind] : undefined;
  if (want === undefined) return `action.kind must be one of ${Object.keys(fields).join(', ')}`;
  if (!hasExactFields(a, want)) return `action: a ${kind as string} action has exactly the fields ${want.join(', ')}`;
  const maxTicks = { name: 'maxTicks', value: checks.maxTicks };
  switch (kind as string) {
    case 'pay':
    case 'wage': {
      if (!isId(a['to'])) return 'action.to must be an Id';
      const r = a['resource'];
      if (typeof r !== 'string' || !CONTRACT_RESOURCES.includes(r)) return 'action.resource must be coin, grain, ore, tools or wood';
      const qty = rangeProblem(a['qty'], 'action.qty', 1n);
      if (qty !== null) return qty;
      if (kind === 'pay') return null;
      const every = rangeProblem(a['everyTicks'], 'action.everyTicks', 1n, maxTicks);
      if (every !== null) return every;
      const until = a['untilTick'];
      if (!isIntString(until)) return 'action.untilTick must be an IntString';
      if (BigInt(until) < E) return `action.untilTick ${until} is before the next tick ${E.toString()}`;
      if (BigInt(until) - E > checks.maxTicks) return `action.untilTick ${until} is more than maxTicks ${checks.maxTicks.toString()} after the next tick ${E.toString()}`;
      return null;
    }
    case 'admit':
    case 'expel':
    case 'head':
      return isId(a['actor']) ? null : 'action.actor must be an Id';
    case 'stopWage':
      return isIntString(a['wageId']) ? null : 'action.wageId must be an IntString';
    case 'charter': {
      const c = charterProblem(a['decision'], a['votingTicks'], checks);
      return c === null ? null : `action.${c}`;
    }
    case 'dissolve':
      return null;
    case 'offer': {
      const body = a['contract'];
      if (body === undefined || !isCObject(body) || !hasExactFields(body, ['parties', 'acceptBy', 'terms'])) return 'action.contract must have exactly the fields parties, acceptBy, terms';
      // the structure of contract-v1 with the organisation as the offerer (phase3-rules-m2 §5.3, §8.1)
      const { parties = null, acceptBy = null, terms = null } = body;
      const checked = validateContract({ schema: 'contract-v1', key, actor: org, parties, acceptBy, terms }, checks, E);
      return checked.ok ? null : `action.contract: ${checked.detail.replace(/^contract-v1: /, '')}`;
    }
    case 'accept':
    case 'withdraw':
      return isId(a['contract']) ? null : 'action.contract must be an Id';
    case 'fulfil':
      if (!isId(a['contract'])) return 'action.contract must be an Id';
      return isIntString(a['term']) ? null : 'action.term must be an IntString';
  }
  return null;
}

/** The six envelopes of phase3-rules-m2 §5 (structure only). */
function validateOrgEnvelope(v: { readonly [k: string]: CValue }, checks: R13Checks, E: bigint): Validation<Payload> {
  const schema = v['schema'] as string;
  const fields: { readonly [s: string]: readonly string[] } = {
    'org-found-v1': ['schema', 'key', 'actor', 'nameB64', 'charter'],
    'org-propose-v1': ['schema', 'key', 'actor', 'org', 'action'],
    'org-vote-v1': ['schema', 'key', 'actor', 'proposal', 'vote'],
    'org-join-v1': ['schema', 'key', 'actor', 'org'],
    'org-leave-v1': ['schema', 'key', 'actor', 'org'],
    'org-decline-v1': ['schema', 'key', 'actor', 'org'],
  };
  const want = fields[schema] ?? [];
  if (!hasExactFields(v, want)) return validationFailure(`${schema}: exactly the fields ${want.join(', ')}`);
  if (!isId(v['key'])) return validationFailure(`${schema}: key must be an Id`);
  if (!isId(v['actor'])) return validationFailure(`${schema}: actor must be an Id`);
  switch (schema) {
    case 'org-found-v1': {
      const name = v['nameB64'];
      if (typeof name !== 'string') return validationFailure('org-found-v1: nameB64 must be a string');
      const bytes = decodeBase64Canonical(name);
      if (bytes === null) return validationFailure('org-found-v1: nameB64 must be canonical Base64 (RFC 4648 §4, padded)');
      if (bytes.length < 1 || BigInt(bytes.length) > ORG_MAX_NAME_BYTES) return validationFailure(`org-found-v1: the name must be 1 .. ${ORG_MAX_NAME_BYTES.toString()} bytes`);
      if (!isWellFormedUtf8(bytes)) return validationFailure('org-found-v1: the name must be well-formed UTF-8');
      const charter = v['charter'];
      if (charter === undefined || !isCObject(charter) || !hasExactFields(charter, ['decision', 'votingTicks'])) return validationFailure('org-found-v1: charter must have exactly the fields decision, votingTicks');
      const c = charterProblem(charter['decision'], charter['votingTicks'], checks);
      if (c !== null) return validationFailure(`org-found-v1: charter.${c}`);
      break;
    }
    case 'org-propose-v1': {
      if (!isId(v['org'])) return validationFailure('org-propose-v1: org must be an Id');
      const problem = actionProblem(v['action'], v['org'], v['key'], checks, E);
      if (problem !== null) return validationFailure(`org-propose-v1: ${problem}`);
      break;
    }
    case 'org-vote-v1':
      if (!isId(v['proposal'])) return validationFailure('org-vote-v1: proposal must be an Id');
      if (v['vote'] !== 'yes' && v['vote'] !== 'no') return validationFailure('org-vote-v1: vote must be "yes" or "no"');
      break;
    default:
      if (!isId(v['org'])) return validationFailure(`${schema}: org must be an Id`);
  }
  return { ok: true, value: v as unknown as OrgEnvelope };
}
