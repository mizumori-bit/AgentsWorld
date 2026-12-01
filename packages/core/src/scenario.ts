import { CanonError, canonicalize, isIntString } from '@mw/canon';
import { adoptDecision } from './decision.ts';
import { InvalidParamsError } from './errors.ts';
import { genesis } from './genesis.ts';
import { GEN_G1_DIGEST, RULES_R2_DIGEST, paramsDigestOf } from './params.ts';
import { publicReceiptOf } from './receipt.ts';
import type { RuleRegistry } from './registry.ts';
import { switchRules } from './rules-switch.ts';
import type { WorldState } from './state.ts';
import { accept, makeEnv, testRegistry, tick } from './transitions.ts';
import type { PublicReceipt } from './types.ts';

export type ScenarioStepOutput = {
  code: string;
  commitNo: string;
  tick: string;
  stateRoot: string;
  controlRoot: string;
  logHead: string;
};

/** Golden-format output of profile §10. */
export type ScenarioOutput = {
  name: string;
  genesis: {
    genDigest: string;
    rulesDigest: string;
    paramsDigest: string;
    stateRoot: string;
    controlRoot: string;
    logHead: string;
  };
  steps: ScenarioStepOutput[];
  final: {
    balances: { [actorId: string]: string };
    bodies: { [actorId: string]: [string, string] };
    orders: { [orderId: string]: { status: string; pc: string; reason: string | null } };
    /** Public receipt (profile §8.3) of every inbox row, by principal, then key. */
    receipts: { [principalId: string]: { [key: string]: PublicReceipt } };
  };
};

/** World id used for `adopt` steps when the scenario does not name one (profile §10). */
export const SCENARIO_DEFAULT_WORLD_ID = 'w-test';

function bad(msg: string): never {
  throw new InvalidParamsError(`scenario: ${msg}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stepOutput(code: string, state: WorldState): ScenarioStepOutput {
  const head = state.head();
  return {
    code,
    commitNo: head.commitNo,
    tick: head.tick,
    stateRoot: head.stateRoot,
    controlRoot: head.controlRoot,
    logHead: head.logHead,
  };
}

const HEX_DIGITS = '0123456789abcdef';
const HEX_VALUE: ReadonlyMap<string, number> = (() => {
  const map = new Map<string, number>();
  for (let i = 0; i < HEX_DIGITS.length; i++) map.set(HEX_DIGITS.charAt(i), i);
  return map;
})();

/** Decode lowercase hex into bytes; null when the text is not lowercase hex of even length. */
function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0) return null;
  const out: number[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    const hi = HEX_VALUE.get(hex.charAt(i));
    const lo = HEX_VALUE.get(hex.charAt(i + 1));
    if (hi === undefined || lo === undefined) return null;
    out.push(hi * 16 + lo);
  }
  return Uint8Array.from(out);
}

/**
 * The bytes a `payload` step stands for: C1(payload) (profile §10). A payload
 * that is not a C1 value (scenario files never contain one) is passed on as
 * plain JSON text so that the strict acceptance path rejects it.
 */
function payloadText(payload: unknown, where: string): string {
  if (payload === undefined) return bad(`${where}.payload is missing`);
  try {
    return canonicalize(payload);
  } catch (e) {
    if (!(e instanceof CanonError)) throw e;
    const text: unknown = JSON.stringify(payload);
    return typeof text === 'string' ? text : bad(`${where}.payload cannot be serialized`);
  }
}

/**
 * The raw body of an `acceptRaw` / `adoptRaw` step: exactly one of `utf8`
 * (text) or `hex` (lowercase hex of even length, any bytes).
 */
function rawBodyOf(step: Record<string, unknown>, where: string): string | Uint8Array {
  const utf8 = step['utf8'];
  const hex = step['hex'];
  if (typeof utf8 === 'string' && hex === undefined) return utf8;
  if (typeof hex === 'string' && utf8 === undefined) {
    const bytes = hexToBytes(hex);
    return bytes ?? bad(`${where}.hex must be lowercase hex of even length`);
  }
  return bad(`${where} needs exactly one of utf8 (string) or hex (string)`);
}

/**
 * Run a cross-check scenario (profile §10) in memory and return the golden-format output.
 *
 * `scenario` is the already decoded scenario document. Step kinds: `accept`
 * (payload), `acceptRaw` (`utf8` text or `hex` bytes), `tick` (count),
 * `switchRules` (rules digest), `adopt` (payload) and `adoptRaw` (`utf8` or
 * `hex`, like `acceptRaw` but without `as`); adoptions are checked against the
 * scenario's `worldId`, default "w-test". Unless a registry is passed, the
 * runner uses `testRegistry()` (r2 version 1 and the test alias version 2),
 * like the reference tooling. `final.receipts` holds the public receipt of
 * every inbox row, by principal and key (profile §10).
 */
export function runScenario(scenario: unknown, registry?: RuleRegistry): ScenarioOutput {
  if (!isRecord(scenario)) return bad('document must be an object');
  const name = scenario['name'];
  const seed = scenario['seed'];
  const steps = scenario['steps'];
  const worldId = scenario['worldId'] ?? SCENARIO_DEFAULT_WORLD_ID;
  if (typeof name !== 'string') return bad('name must be a string');
  if (typeof seed !== 'string') return bad('seed must be a string');
  if (typeof worldId !== 'string') return bad('worldId must be a string');
  if (!Array.isArray(steps)) return bad('steps must be an array');

  const env = makeEnv(seed, scenario['params'], registry ?? testRegistry());
  const g = genesis(env);
  let state = g.state;
  const out: ScenarioStepOutput[] = [];

  steps.forEach((step: unknown, i: number) => {
    const where = `steps[${String(i)}]`;
    if (!isRecord(step)) return bad(`${where} must be an object`);
    const op = step['op'];
    if (op === 'tick') {
      const count = step['count'];
      if (!isIntString(count)) return bad(`${where}.count must be an IntString`);
      for (let k = 0n; k < BigInt(count); k += 1n) {
        state = tick(state, env).state;
        out.push(stepOutput('TICKED', state));
      }
      return;
    }
    if (op === 'accept' || op === 'acceptRaw') {
      const as = step['as'];
      if (typeof as !== 'string') return bad(`${where}.as must be a string`);
      const body = op === 'accept' ? payloadText(step['payload'], where) : rawBodyOf(step, where);
      const result = accept(state, env, as, body);
      if (result.code === 'ACCEPTED') state = result.state;
      out.push(stepOutput(result.code, state));
      return;
    }
    if (op === 'switchRules') {
      const rules = step['rules'];
      if (typeof rules !== 'string') return bad(`${where}.rules must be a string`);
      const result = switchRules(state, env, rules);
      if (result.code === 'RULES_SWITCHED') state = result.state;
      out.push(stepOutput(result.code, state));
      return;
    }
    if (op === 'adopt' || op === 'adoptRaw') {
      const body = op === 'adopt' ? payloadText(step['payload'], where) : rawBodyOf(step, where);
      const result = adoptDecision(state, env, worldId, body);
      if (result.code === 'ADOPTED') state = result.state;
      out.push(stepOutput(result.code, state));
      return;
    }
    return bad(`${where}.op is unknown`);
  });

  const balances: { [actorId: string]: string } = {};
  for (const row of state.rows('balance')) {
    if (row.resource === env.params.resource) balances[row.actorId] = row.qty;
  }
  const bodies: { [actorId: string]: [string, string] } = {};
  for (const row of state.rows('body')) bodies[row.actorId] = [row.x, row.y];
  const orders: { [orderId: string]: { status: string; pc: string; reason: string | null } } = {};
  for (const row of state.rows('order')) orders[row.orderId] = { status: row.status, pc: row.pc, reason: row.reason };
  const receipts: { [principalId: string]: { [key: string]: PublicReceipt } } = {};
  for (const row of state.rows('inbox')) {
    const receipt = publicReceiptOf(state, row.principalId, row.key);
    if (receipt === undefined) continue;
    // own properties only: an Id such as "constructor" must not reach Object.prototype
    const byKey = Object.hasOwn(receipts, row.principalId) ? receipts[row.principalId] : undefined;
    if (byKey === undefined) receipts[row.principalId] = { [row.key]: receipt };
    else byKey[row.key] = receipt;
  }

  return {
    name,
    genesis: {
      genDigest: GEN_G1_DIGEST,
      rulesDigest: RULES_R2_DIGEST,
      paramsDigest: paramsDigestOf(env.params),
      stateRoot: g.state.stateRoot,
      controlRoot: g.state.controlRoot,
      logHead: g.state.logHead,
    },
    steps: out,
    final: { balances, bodies, orders, receipts },
  };
}
