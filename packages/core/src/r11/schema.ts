import { canonicalBytes, decodeBase64Canonical, isId, isIntString, isWellFormedUtf8 } from '@mw/canon';
import type { CValue } from '@mw/canon';
import type { ParsedLimits } from '../params.ts';
import { hasExactFields, isCObject, validateOp, validatePayloadWith, validatePlan, validationFailure } from '../r2/schema.ts';
import type { OpValidator, Validation } from '../r2/schema.ts';
import type { AcceptV1, Attention, ConfigV1, ContractV1, FulfilV1, Op, Payload, RevokeV1, Routine, Stage, Term, WithdrawV1 } from '../types.ts';

/** The recipes CRAFT knows (phase1-rules-m1 §6). */
export const R11_RECIPES = ['tools'] as const;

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
export const R11_TRADED: readonly string[] = ['grain', 'ore', 'tools', 'wood'];

/** The Parameters the r11 acceptance checks need besides the limits. */
export type R11Checks = {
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
 * The ops of rule bundle r11: r2's MOVE and TRANSFER, WORK and CRAFT
 * (phase1-rules-m1 §6), SELL and BUY with a traded resource and 1 <= qty <=
 * maxTradeQty (phase1-rules-m3 §5), SAY (phase2-rules-m1 §6).
 */
export function validateOpR11(v: CValue, where: string, checks: Pick<R11Checks, 'maxTradeQty' | 'maxSpeechBytes'>): Validation<Op> {
  if (!isCObject(v)) return validationFailure(`${where}: op must be an object`);
  const kind = v['kind'];
  if (kind === 'SELL' || kind === 'BUY') {
    if (!hasExactFields(v, ['kind', 'resource', 'qty'])) return validationFailure(`${where}: ${kind} has unknown or missing fields`);
    const resource = v['resource'];
    if (typeof resource !== 'string' || !R11_TRADED.includes(resource)) return validationFailure(`${where}: resource must be grain, ore, tools or wood`);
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
    if (!(R11_RECIPES as readonly CValue[]).includes(v['recipe'] ?? null)) return validationFailure(`${where}: unknown recipe`);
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
const ATTENTION_FIELDS = ['contract', 'daily', 'heard', 'hungerWake', 'orderDone', 'orderFailed', 'routineStopped'] as const;
const ROUTINE_FIELDS = ['plan', 'maxRuns', 'untilTick', 'stopIfHungerAtLeast', 'everyTicks', 'stopAfterFailures'] as const;
const CONFIG_FIELDS: readonly string[] = ['schema', 'key', 'actor', 'attention', 'routine'];

/** An Attention (phase2-rules-m1 §4.1, phase3-rules-m1 §7): all seven fields, levels low / notify / wake, hungerWake an IntString >= 1. */
function validateAttention(v: CValue | undefined): Validation<Attention> {
  if (v === undefined || !isCObject(v) || !hasExactFields(v, ATTENTION_FIELDS)) return validationFailure('config-v1: attention must have exactly its seven fields');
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
function validateRoutine(v: CValue | undefined, limits: ParsedLimits, opOf: OpValidator, checks: R11Checks, E: bigint): Validation<Routine> {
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
function validateConfig(v: { readonly [k: string]: CValue }, limits: ParsedLimits, opOf: OpValidator, checks: R11Checks, E: bigint): Validation<ConfigV1> {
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
 * Structural check of a body under r11 (profile v2 §6.4 step 1): `command-v1`
 * and `cancel-v2` with the r11 ops, and `config-v1` (phase2-rules-m1 §7), whose
 * routine must end after E, the tick the body would be eligible at.
 */
export function validatePayloadR11(v: CValue, limits: ParsedLimits, checks: R11Checks, E: bigint): Validation<Payload> {
  const opOf: OpValidator = (op, where) => validateOpR11(op, where, checks);
  if (isCObject(v) && v['schema'] === 'config-v1') {
    if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return validationFailure('body exceeds maxCommandBytes');
    return validateConfig(v, limits, opOf, checks, E);
  }
  // phase3-rules-m1 §4: the contract envelopes
  if (isCObject(v) && typeof v['schema'] === 'string' && CONTRACT_SCHEMAS.includes(v['schema'])) {
    if (BigInt(canonicalBytes(v).length) > limits.maxCommandBytes) return validationFailure('body exceeds maxCommandBytes');
    return validateContractEnvelope(v, checks, E);
  }
  const payload = validatePayloadWith(v, limits, opOf);
  // r11: the pace checks of a command's plan (phase2-rules-m3 §3.4)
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
const GRANT_OPS: readonly string[] = ['cancel', 'command'];
const TERM_FIELDS: { readonly [kind: string]: readonly string[] } = {
  deposit: ['kind', 'party', 'resource', 'qty'],
  deliver: ['kind', 'party', 'resource', 'qty', 'within'],
  pay: ['kind', 'to', 'resource', 'qty', 'after', 'onDelivery'],
  grant: ['kind', 'from', 'to', 'ops', 'after', 'until'],
};

/** An IntString in lo .. hi (hi absent: no upper bound). */
function inRange(v: CValue | undefined, lo: bigint, hi?: bigint): boolean {
  return isIntString(v) && BigInt(v) >= lo && (hi === undefined || BigInt(v) <= hi);
}

/** One term of contract-v1 (phase3-rules-m1 §4.2), its references checked against the parties. */
function validateTerm(t: CValue, where: string, parties: readonly string[], checks: R11Checks): Validation<Term> {
  if (!isCObject(t)) return validationFailure(`${where}: a term must be an object`);
  const kind = t['kind'];
  const fields = typeof kind === 'string' && Object.hasOwn(TERM_FIELDS, kind) ? TERM_FIELDS[kind] : undefined;
  if (fields === undefined) return validationFailure(`${where}: kind must be deposit, deliver, pay or grant`);
  if (!hasExactFields(t, fields)) return validationFailure(`${where}: ${kind as string} has unknown or missing fields`);
  const isParty = (x: CValue | undefined): boolean => typeof x === 'string' && parties.includes(x);
  if (kind === 'grant') {
    if (!isParty(t['from']) || !isParty(t['to'])) return validationFailure(`${where}: from and to must be parties`);
    if (t['from'] === t['to']) return validationFailure(`${where}: from and to must differ`);
    const ops = t['ops'];
    if (!Array.isArray(ops) || ops.length < 1 || !ops.every((op) => typeof op === 'string' && GRANT_OPS.includes(op))) {
      return validationFailure(`${where}: ops must be a non-empty subset of ["cancel","command"]`);
    }
    for (let i = 1; i < ops.length; i++) if (!((ops[i - 1] as string) < (ops[i] as string))) return validationFailure(`${where}: ops must be in byte order without duplicates`);
    if (!inRange(t['after'], 0n, checks.maxTicks) || !inRange(t['until'], 0n, checks.maxTicks)) return validationFailure(`${where}: after and until must be IntStrings in 0 .. maxTicks`);
    if (!(BigInt(t['after'] as string) < BigInt(t['until'] as string))) return validationFailure(`${where}: after must be less than until`);
    return { ok: true, value: t as unknown as Term };
  }
  const who = kind === 'pay' ? t['to'] : t['party'];
  if (!isParty(who)) return validationFailure(`${where}: ${kind === 'pay' ? 'to' : 'party'} must be a party`);
  const resource = t['resource'];
  if (typeof resource !== 'string' || !CONTRACT_RESOURCES.includes(resource)) return validationFailure(`${where}: resource must be coin, grain, ore, tools or wood`);
  if (!inRange(t['qty'], 1n)) return validationFailure(`${where}: qty must be an IntString >= 1`);
  if (kind === 'deliver' && !inRange(t['within'], 1n, checks.maxTicks)) return validationFailure(`${where}: within must be an IntString in 1 .. maxTicks`);
  if (kind === 'pay') {
    if (!inRange(t['after'], 0n, checks.maxTicks)) return validationFailure(`${where}: after must be an IntString in 0 .. maxTicks`);
    const onDelivery = t['onDelivery'];
    if (onDelivery !== null) {
      if (!isIntString(onDelivery)) return validationFailure(`${where}: onDelivery must be null or the number of a deliver term`);
      if (t['after'] !== '0') return validationFailure(`${where}: a pay on delivery must have after "0"`);
    }
  }
  return { ok: true, value: t as unknown as Term };
}

/**
 * contract-v1 (phase3-rules-m1 §4.2 structure): 2 <= |parties| <= maxParties without duplicates, actor among
 * them; 1 <= |terms| <= maxTerms; E <= acceptBy <= E + maxTicks; every term well formed; onDelivery names a
 * deliver term; and the conservation of every resource.
 */
function validateContract(v: { readonly [k: string]: CValue }, checks: R11Checks, E: bigint): Validation<ContractV1> {
  if (!hasExactFields(v, ['schema', 'key', 'actor', 'parties', 'acceptBy', 'terms'])) return validationFailure('contract-v1: unknown or missing fields');
  if (!isId(v['key'])) return validationFailure('contract-v1: key must be an Id');
  if (!isId(v['actor'])) return validationFailure('contract-v1: actor must be an Id');
  const parties = v['parties'];
  if (!Array.isArray(parties) || !parties.every((p) => isId(p))) return validationFailure('contract-v1: parties must be an array of Ids');
  const names = parties as readonly string[];
  if (BigInt(names.length) < 2n || BigInt(names.length) > checks.maxParties) return validationFailure('contract-v1: parties must number 2 .. maxParties');
  if (new Set(names).size !== names.length) return validationFailure('contract-v1: parties must not repeat');
  if (!names.includes(v['actor'])) return validationFailure('contract-v1: actor must be one of the parties');
  if (!inRange(v['acceptBy'], E, E + checks.maxTicks)) return validationFailure('contract-v1: acceptBy must be an IntString in E .. E + maxTicks');
  const terms = v['terms'];
  if (!Array.isArray(terms) || BigInt(terms.length) < 1n || BigInt(terms.length) > checks.maxTerms) return validationFailure('contract-v1: terms must number 1 .. maxTerms');
  const checked: Term[] = [];
  for (let i = 0; i < terms.length; i++) {
    const term = validateTerm(terms[i] as CValue, `contract-v1: terms[${String(i)}]`, names, checks);
    if (!term.ok) return term;
    checked.push(term.value);
  }
  // onDelivery names a deliver term (0-based)
  for (let i = 0; i < checked.length; i++) {
    const t = checked[i];
    if (t?.kind !== 'pay' || t.onDelivery === null) continue;
    const index = BigInt(t.onDelivery);
    const target = checked.find((_, j) => BigInt(j) === index);
    if (target?.kind !== 'deliver') return validationFailure(`contract-v1: terms[${String(i)}]: onDelivery must name a deliver term`);
  }
  // conservation: Σ pay ≤ Σ deposit + Σ deliver and Σ pay (onDelivery null) ≤ Σ deposit, per resource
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
        if (t.onDelivery === null) payFree += q;
      } else if (t.kind === 'deposit') deposit += q;
      else deliver += q;
    }
    if (pay > deposit + deliver || payFree > deposit) return validationFailure(`contract-v1: the terms pay more ${r} than is deposited or delivered`);
  }
  return { ok: true, value: v as unknown as ContractV1 };
}

/** accept-v1, fulfil-v1, revoke-v1, withdraw-v1, or contract-v1 (phase3-rules-m1 §4). */
function validateContractEnvelope(v: { readonly [k: string]: CValue }, checks: R11Checks, E: bigint): Validation<Payload> {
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
