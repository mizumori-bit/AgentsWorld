import { CanonError, canonicalize, isIntString } from '@mw/canon';
import { adoptDecision } from './decision.ts';
import { GEN_G2_DIGEST, RULES_R14_DIGEST } from './digests.ts';
import { InvalidParamsError } from './errors.ts';
import type { GenesisStage } from './errors.ts';
import { TERRAIN_LETTER, g2Layout } from './g2/generate.ts';
import type { Terrain } from './g2/generate.ts';
import { G2_PARAMS_SCHEMA } from './g2/params.ts';
import { genesis } from './genesis.ts';
import { incarnate } from './incarnate.ts';
import { GEN_G1_DIGEST, RULES_R2_DIGEST, isG2Params, paramsDigestOf } from './params.ts';
import { publicReceiptOf } from './receipt.ts';
import type { RuleRegistry } from './registry.ts';
import { switchRules } from './rules-switch.ts';
import type { WorldState } from './state.ts';
import { accept, makeWorldEnv, testRegistry, tick } from './transitions.ts';
import type {
  CommitBundle,
  ContractRow,
  DefRow,
  ExpRow,
  FindingRow,
  G2Env,
  InventionRow,
  KnowRow,
  LawRow,
  LedgerRow,
  MuseRow,
  OrgRow,
  ProposalRow,
  PopulationRow,
  PublicReceipt,
  SettlementRow,
  TradedAmounts,
  WorldEnv,
} from './types.ts';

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

/** Golden-format output of a g2 scenario (phase1-rules-m1 §8). */
export type G2ScenarioOutput = {
  name: string;
  genesis: ScenarioOutput['genesis'] & {
    /** Terrain initials (w/p/f/h/m), one string per row y = 0 … height-1. */
    cells: string[];
    /** Settlement centres in settlement order. */
    settlements: [string, string][];
    /** phase3-rules-m3 §14: every law row by "method,place" (pairs without a reaction absent). */
    laws: { [methodPlace: string]: LawRow };
    /** phase3-rules-m3 §14: the grade of every site by "x,y". */
    grades: { [siteKey: string]: string };
  };
  steps: ScenarioStepOutput[];
  final: {
    /** actor → resource → quantity. */
    balances: { [actorId: string]: { [resource: string]: string } };
    bodies: { [actorId: string]: [string, string] };
    orders: { [orderId: string]: { status: string; pc: string; reason: string | null } };
    receipts: { [principalId: string]: { [key: string]: PublicReceipt } };
    /** The whole ledger row of every resource. */
    ledger: { [resource: string]: LedgerRow };
    /** Only the sites that were acted on: those whose row differs from its genesis row. */
    sites: { [siteKey: string]: { stock: string; asOfDay: string } };
    /** Every person's fatigue, hunger and tool wear (phase1-rules-m2 §7). */
    vital: { [actorId: string]: { fatigue: string; hunger: string; toolWear: string } };
    /** Every person's npc row without its key (phase1-rules-m2 §7). */
    npc: { [actorId: string]: { home: string; controller: string; traits: { caution: string; diligence: string; thrift: string } } };
    /** Every mind row without its key (phase1-rules-m2 §7). */
    mind: { [actorId: string]: { thinkAt: string } };
    /** The rows of the settlement table, by settlementId (phase1-rules-m2 §7). */
    settlements: { [settlementId: string]: SettlementRow };
    /** The prices of every market, by settlementId (phase1-rules-m3 §8). */
    markets: { [settlementId: string]: { prices: TradedAmounts } };
    /** Every belief row, by actorId, then settlementId (phase1-rules-m3 §8). */
    beliefs: { [actorId: string]: { [settlementId: string]: { prices: TradedAmounts; seenAt: string; x: string; y: string } } };
    /** The whole population row of every settlement, by settlementId (phase1-rules-m4 §9). */
    population: { [settlementId: string]: PopulationRow };
    /** Every board row, by host, then about: its prices and seenAt (phase1-rules-m4 §9). */
    boards: { [host: string]: { [about: string]: { prices: TradedAmounts; seenAt: string } } };
    /** The whole muse row of every external body, by actorId (phase2-rules-m1 §10). */
    muses: { [actorId: string]: MuseRow };
    /** Every body's experience rows, by actorId, in seq order; bodies without any item are absent (phase2-rules-m1 §10). */
    exp: { [actorId: string]: ExpRow[] };
    /** The rows of the contract table, by contractId (phase3-rules-m1 §12). */
    contracts: { [contractId: string]: ContractRow };
    /** The rows of the org and proposal tables, by orgId and proposalId (phase3-rules-m2). */
    orgs: { [orgId: string]: OrgRow };
    proposals: { [proposalId: string]: ProposalRow };
    /** phase3-rules-m3 §14: actorId → findingId → finding row (bodies without a row absent). */
    findings: { [actorId: string]: { [findingId: string]: FindingRow } };
    /** inventionId → invention row. */
    inventions: { [inventionId: string]: InventionRow };
    /** defId → def row. */
    defs: { [defId: string]: DefRow };
    /** actorId → defId → know row (bodies without a row absent). */
    knows: { [actorId: string]: { [defId: string]: KnowRow } };
  };
};

/** Golden form of a g2 scenario whose genesis is refused (phase1-rules-m1 §8). */
export type ScenarioGenesisFailure = { name: string; genesisError: 'INVALID_PARAMS'; stage: GenesisStage };

/** Any golden-format output. */
export type AnyScenarioOutput = ScenarioOutput | G2ScenarioOutput | ScenarioGenesisFailure;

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
 * Run a cross-check scenario (profile §10; phase1-rules-m1 §8 for g2) in
 * memory and return the golden-format output.
 *
 * `scenario` is the already decoded scenario document. Step kinds: `accept`
 * (payload), `acceptRaw` (`utf8` text or `hex` bytes), `tick` (count),
 * `switchRules` (rules digest), `adopt` (payload) and `adoptRaw` (`utf8` or
 * `hex`, like `acceptRaw` but without `as`) and `incarnate` (`principal`,
 * `settlement`; phase2-rules-m1 §10); adoptions are checked against the
 * scenario's `worldId`, default "w-test". Unless a registry is passed, the
 * runner uses `testRegistry()` (r2 and r14, each with its test alias version 2),
 * like the reference tooling. `final.receipts` holds the public receipt of
 * every inbox row, by principal and key (profile §10).
 *
 * The generator is chosen by `params.schema`. A g1 scenario returns the
 * profile §10 shape (`ScenarioOutput`) and throws for invalid params or seed.
 * A g2 scenario returns `G2ScenarioOutput` (phase1-rules-m1 §8 additions:
 * `genesis.cells`, `genesis.settlements`, two-level `final.balances`,
 * `final.ledger`, `final.sites`, `final.vital`; phase1-rules-m2 §7:
 * `final.npc`, `final.mind`, `final.settlements`, fatigue in `final.vital`,
 * mind orders in `final.orders`; phase1-rules-m3 §8: `final.markets`,
 * `final.beliefs`; phase1-rules-m4 §9: `final.population`, `final.boards`; phase2-rules-m1 §10:
 * `final.muses`, `final.exp`), or, when genesis is refused, the failure form
 * `{name, genesisError: "INVALID_PARAMS", stage: "params" | "settlements"}`.
 */
export function runScenario(scenario: unknown, registry?: RuleRegistry): AnyScenarioOutput {
  if (!isRecord(scenario)) return bad('document must be an object');
  const name = scenario['name'];
  const seed = scenario['seed'];
  const steps = scenario['steps'];
  const worldId = scenario['worldId'] ?? SCENARIO_DEFAULT_WORLD_ID;
  if (typeof name !== 'string') return bad('name must be a string');
  if (typeof seed !== 'string') return bad('seed must be a string');
  if (typeof worldId !== 'string') return bad('worldId must be a string');
  if (!Array.isArray(steps)) return bad('steps must be an array');

  const params = scenario['params'];
  // any g2 schema, retired ones included (g2-params-v1 is INVALID_PARAMS, stage params: phase1-rules-m2 §11), takes the g2 failure form
  const schema = isRecord(params) ? params['schema'] : undefined;
  const isG2 = schema === G2_PARAMS_SCHEMA || (typeof schema === 'string' && schema.startsWith('g2-params-'));
  let env: WorldEnv;
  let g: { state: WorldState; commit: CommitBundle };
  try {
    env = makeWorldEnv(seed, params, registry ?? testRegistry());
    g = genesis(env);
  } catch (e) {
    if (isG2 && e instanceof InvalidParamsError) return { name, genesisError: 'INVALID_PARAMS', stage: e.stage };
    throw e;
  }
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
    if (op === 'incarnate') {
      const principal = step['principal'];
      const settlement = step['settlement'];
      if (typeof principal !== 'string' || typeof settlement !== 'string') return bad(`${where} needs principal and settlement strings`);
      const result = incarnate(state, env, principal, settlement);
      if (result.code === 'INCARNATED') state = result.state;
      out.push(stepOutput(result.code, state));
      return;
    }
    return bad(`${where}.op is unknown`);
  });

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

  const envParams = env.params;
  if (isG2Params(envParams)) {
    return g2Output(name, { seed: env.seed, params: envParams, registry: env.registry }, g.state, state, out, { bodies, orders, receipts });
  }

  const balances: { [actorId: string]: string } = {};
  for (const row of state.rows('balance')) {
    if (row.resource === envParams.resource) balances[row.actorId] = row.qty;
  }
  return {
    name,
    genesis: {
      genDigest: GEN_G1_DIGEST,
      rulesDigest: RULES_R2_DIGEST,
      paramsDigest: paramsDigestOf(envParams),
      stateRoot: g.state.stateRoot,
      controlRoot: g.state.controlRoot,
      logHead: g.state.logHead,
    },
    steps: out,
    final: { balances, bodies, orders, receipts },
  };
}

/** Assign an own property (never reaching Object.prototype, whatever the key). */
function setOwn<V>(o: { [k: string]: V }, key: string, value: V): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The g2 golden output (phase1-rules-m1 §8) of a finished run. */
function g2Output(
  name: string,
  env: G2Env,
  genesisState: WorldState,
  state: WorldState,
  steps: ScenarioStepOutput[],
  common: Pick<G2ScenarioOutput['final'], 'bodies' | 'orders' | 'receipts'>,
): G2ScenarioOutput {
  const width = BigInt(env.params.map.width);
  const height = BigInt(env.params.map.height);
  const cells: string[] = [];
  for (let y = 0n; y < height; y += 1n) {
    let line = '';
    for (let x = 0n; x < width; x += 1n) {
      const cell = genesisState.get('cell', `${x.toString()},${y.toString()}`);
      const letter = cell?.terrain === undefined ? undefined : TERRAIN_LETTER[cell.terrain as Terrain];
      if (letter === undefined) throw new InvalidParamsError(`scenario: cell ${x.toString()},${y.toString()} has no terrain`);
      line += letter;
    }
    cells.push(line);
  }
  const settlements = g2Layout(env.seed, env.params).centres.map((c): [string, string] => [c.x.toString(), c.y.toString()]);
  // phase3-rules-m3 §14: the laws and the grades of the world, as Genesis made them
  const laws: G2ScenarioOutput['genesis']['laws'] = {};
  for (const row of genesisState.rows('law')) setOwn(laws, `${row.method},${row.place}`, row);
  const grades: G2ScenarioOutput['genesis']['grades'] = {};
  for (const row of genesisState.rows('site')) setOwn(grades, `${row.x},${row.y}`, row.grade);

  const balances: G2ScenarioOutput['final']['balances'] = {};
  for (const row of state.rows('balance')) {
    const byResource = Object.hasOwn(balances, row.actorId) ? balances[row.actorId] : undefined;
    if (byResource === undefined) setOwn(balances, row.actorId, { [row.resource]: row.qty });
    else setOwn(byResource, row.resource, row.qty);
  }
  const ledger: G2ScenarioOutput['final']['ledger'] = {};
  for (const row of state.rows('ledger')) setOwn(ledger, row.resource, row);
  const sites: G2ScenarioOutput['final']['sites'] = {};
  for (const e of state.entries('site')) {
    const before = genesisState.get('site', e.key);
    if (before !== undefined && canonicalize(before) === canonicalize(e.row)) continue;
    setOwn(sites, `${e.row.x},${e.row.y}`, { stock: e.row.stock, asOfDay: e.row.asOfDay });
  }
  const vital: G2ScenarioOutput['final']['vital'] = {};
  for (const row of state.rows('vital')) setOwn(vital, row.actorId, { fatigue: row.fatigue, hunger: row.hunger, toolWear: row.toolWear });
  const npc: G2ScenarioOutput['final']['npc'] = {};
  for (const row of state.rows('npc')) setOwn(npc, row.actorId, { home: row.home, controller: row.controller, traits: row.traits });
  const mind: G2ScenarioOutput['final']['mind'] = {};
  for (const row of state.rows('mind')) setOwn(mind, row.actorId, { thinkAt: row.thinkAt });
  const settlementRows: G2ScenarioOutput['final']['settlements'] = {};
  for (const row of state.rows('settlement')) setOwn(settlementRows, row.settlementId, row);
  const markets: G2ScenarioOutput['final']['markets'] = {};
  for (const row of state.rows('market')) setOwn(markets, row.settlementId, { prices: row.prices });
  const beliefs: G2ScenarioOutput['final']['beliefs'] = {};
  for (const row of state.rows('belief')) {
    const entry = { prices: row.prices, seenAt: row.seenAt, x: row.x, y: row.y };
    const bySettlement = Object.hasOwn(beliefs, row.actorId) ? beliefs[row.actorId] : undefined;
    if (bySettlement === undefined) setOwn(beliefs, row.actorId, { [row.settlementId]: entry });
    else setOwn(bySettlement, row.settlementId, entry);
  }
  const population: G2ScenarioOutput['final']['population'] = {};
  for (const row of state.rows('population')) setOwn(population, row.settlementId, row);
  const boards: G2ScenarioOutput['final']['boards'] = {};
  for (const row of state.rows('board')) {
    const entry = { prices: row.prices, seenAt: row.seenAt };
    const byAbout = Object.hasOwn(boards, row.host) ? boards[row.host] : undefined;
    if (byAbout === undefined) setOwn(boards, row.host, { [row.about]: entry });
    else setOwn(byAbout, row.about, entry);
  }

  const muses: G2ScenarioOutput['final']['muses'] = {};
  for (const row of state.rows('muse')) setOwn(muses, row.actorId, row);
  // only bodies with at least one item appear (a body with an empty log has no entry)
  const exp: G2ScenarioOutput['final']['exp'] = {};
  for (const row of state.rows('exp')) {
    const list = Object.hasOwn(exp, row.actorId) ? exp[row.actorId] : undefined;
    if (list === undefined) setOwn(exp, row.actorId, [row]);
    else list.push(row);
  }
  // phase3-rules-m1 §12: the rows of the contract table, by contractId
  const contracts: G2ScenarioOutput['final']['contracts'] = {};
  for (const row of state.rows('contract')) setOwn(contracts, row.contractId, row);
  const orgs: G2ScenarioOutput['final']['orgs'] = {};
  for (const row of state.rows('org')) setOwn(orgs, row.orgId, row);
  const proposals: G2ScenarioOutput['final']['proposals'] = {};
  for (const row of state.rows('proposal')) setOwn(proposals, row.proposalId, row);
  // phase3-rules-m3 §14: findings and knows by body, then id; inventions and definitions by id
  const findings: G2ScenarioOutput['final']['findings'] = {};
  for (const row of state.rows('finding')) {
    const byId = Object.hasOwn(findings, row.actorId) ? findings[row.actorId] : undefined;
    if (byId === undefined) setOwn(findings, row.actorId, { [row.findingId]: row });
    else setOwn(byId, row.findingId, row);
  }
  const inventions: G2ScenarioOutput['final']['inventions'] = {};
  for (const row of state.rows('invention')) setOwn(inventions, row.inventionId, row);
  const defs: G2ScenarioOutput['final']['defs'] = {};
  for (const row of state.rows('def')) setOwn(defs, row.defId, row);
  const knows: G2ScenarioOutput['final']['knows'] = {};
  for (const row of state.rows('know')) {
    const byId = Object.hasOwn(knows, row.actorId) ? knows[row.actorId] : undefined;
    if (byId === undefined) setOwn(knows, row.actorId, { [row.defId]: row });
    else setOwn(byId, row.defId, row);
  }
  // rows come in C1(key) order, which is not seq order ("10" before "9"): sort each log by seq
  for (const list of Object.values(exp)) list.sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0));

  return {
    name,
    genesis: {
      genDigest: GEN_G2_DIGEST,
      rulesDigest: RULES_R14_DIGEST,
      paramsDigest: paramsDigestOf(env.params),
      stateRoot: genesisState.stateRoot,
      controlRoot: genesisState.controlRoot,
      logHead: genesisState.logHead,
      cells,
      settlements,
      laws,
      grades,
    },
    steps,
    final: {
      balances,
      ...common,
      ledger,
      sites,
      vital,
      npc,
      mind,
      settlements: settlementRows,
      markets,
      beliefs,
      population,
      boards,
      muses,
      exp,
      contracts,
      orgs,
      proposals,
      findings,
      inventions,
      defs,
      knows,
    },
  };
}
