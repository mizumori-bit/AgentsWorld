import { isIntString } from '@mw/canon';
import { InvalidParamsError } from './errors.ts';
import { genesis } from './genesis.ts';
import { GEN_G1_DIGEST, RULES_R1_DIGEST, paramsDigestOf } from './params.ts';
import type { RuleRegistry } from './registry.ts';
import type { WorldState } from './state.ts';
import { accept, makeEnv, tick } from './transitions.ts';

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
  };
};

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

/**
 * Run a cross-check scenario (profile §10) in memory and return the golden-format output.
 *
 * `scenario` is the already decoded scenario document. It is deliberately NOT
 * required to be strictly parsed: an `accept` payload may hold anything the
 * scenario author wrote (it is re-serialized with JSON.stringify and then goes
 * through the strict acceptance path), and `acceptRaw.utf8` is passed as text.
 */
export function runScenario(scenario: unknown, registry?: RuleRegistry): ScenarioOutput {
  if (!isRecord(scenario)) return bad('document must be an object');
  const name = scenario['name'];
  const seed = scenario['seed'];
  const steps = scenario['steps'];
  if (typeof name !== 'string') return bad('name must be a string');
  if (typeof seed !== 'string') return bad('seed must be a string');
  if (!Array.isArray(steps)) return bad('steps must be an array');

  const env = registry === undefined ? makeEnv(seed, scenario['params']) : makeEnv(seed, scenario['params'], registry);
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
      let body: string;
      if (op === 'acceptRaw') {
        const utf8 = step['utf8'];
        if (typeof utf8 !== 'string') return bad(`${where}.utf8 must be a string`);
        body = utf8;
      } else {
        const text: unknown = JSON.stringify(step['payload']);
        if (typeof text !== 'string') return bad(`${where}.payload is missing`);
        body = text;
      }
      const result = accept(state, env, as, body);
      if (result.code === 'ACCEPTED') state = result.state;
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

  return {
    name,
    genesis: {
      genDigest: GEN_G1_DIGEST,
      rulesDigest: RULES_R1_DIGEST,
      paramsDigest: paramsDigestOf(env.params),
      stateRoot: g.state.stateRoot,
      controlRoot: g.state.controlRoot,
      logHead: g.state.logHead,
    },
    steps: out,
    final: { balances, bodies, orders },
  };
}
