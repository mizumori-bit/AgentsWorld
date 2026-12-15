import { INT64_MAX, divNonNeg, isId, isIntString } from '@mw/canon';
import { InvalidParamsError } from '../errors.ts';
import { LIMIT_FIELDS, hasExactKeys, isPlainObject, isSystemPrincipal } from '../params-common.ts';
import type { G2Params } from '../types.ts';
import { MAX_EXPERIMENT_QTY } from './constants.ts';

/** Schema name of the g2 Parameters (phase3-rules-m3 §2; g2-params-v1 to -v9 are not accepted any more). */
export const G2_PARAMS_SCHEMA = 'g2-params-v10';

/** The five resources of g2, in ascending byte order (phase1-rules-m1 §3.5). */
export const G2_RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood'] as const;
export type G2Resource = (typeof G2_RESOURCES)[number];
/** The resources a market trades, in the order of phase1-rules-m3 §2 and §6 (also their byte order). */
export const TRADED = ['grain', 'ore', 'tools', 'wood'] as const;
export type Traded = (typeof TRADED)[number];
const MARKET_FIELDS = ['coin', 'stock', 'target', 'price', 'priceMin', 'priceMax', 'bidPerMille', 'maxTradeQty'];

const POPULATION_FIELDS = ['start', 'max', 'grainPerMille', 'workPerMille', 'toolWearPerMille', 'woodPerBirth', 'birthPerMille', 'birthEveryDays', 'starveDays', 'deathPerMille', 'migrateDays', 'migratePerMille'] as const;

const FIELDS = [
  'schema',
  'map',
  'calendar',
  'settlements',
  'npcsPerSettlement',
  'start',
  'laws',
  'principals',
  'limits',
  'market',
  'keep',
  'population',
  'tax',
  'rumour',
  'muse',
  'contract',
  'research',
];
/** The limits of g2: profile v2 §4.1 plus the mind pool's tick budget (phase2-rules-m1 §2, §3). */
const G2_LIMIT_FIELDS = [...LIMIT_FIELDS, 'mindBudget'] as const;
const MUSE_FIELDS = ['lifespanTicks', 'hearRadius', 'maxSpeechBytes', 'maxRoutineRuns'] as const;
const CONTRACT_FIELDS = ['maxParties', 'maxTerms', 'maxTicks', 'maxLivePerPrincipal'] as const;
const RESEARCH_FIELDS = ['lawPerMille', 'lawLossPerMille', 'maxLawQty', 'reviewTicks', 'reviewPerStep'] as const;
/** The largest maxSpeechBytes (phase2-rules-m1 §2). */
const MAX_SPEECH_BYTES = 4096n;
const MAP_FIELDS = ['width', 'height', 'lattice'];
const CALENDAR_FIELDS = ['ticksPerDay', 'daysPerYear', 'daysPerSeason'];
const SETTLEMENT_FIELDS = ['count', 'radius', 'minSpacing'];
const START_FIELDS = ['grain', 'coin', 'toolsEvery'];
const LAW_NUMBERS = [
  'fieldCap',
  'fieldGrowth',
  'timberCap',
  'timberGrowth',
  'oreMin',
  'oreSpan',
  'yieldField',
  'yieldWood',
  'yieldOre',
  'toolBonus',
  'toolLife',
  'hungerMax',
  'sightRadius',
  'ticksPerStep',
  'restTicks',
  'fatigueRecovery',
  'stepCost',
  'fatigueMax',
] as const;
const LAW_FIELDS = [...LAW_NUMBERS, 'growingSeasons'];

const MAX_CELLS = 65536n;
const MAX_LATTICE = 64n;
const MAX_NPCS = 1000n;

/** A generated person id `n/k/i` in canonical decimal, as its two numbers; null for anything else. */
export function parsePersonId(id: string): { readonly k: bigint; readonly i: bigint } | null {
  const m = /^n\/(0|[1-9][0-9]*)\/(0|[1-9][0-9]*)$/.exec(id);
  if (m === null) return null;
  const k = m[1];
  const i = m[2];
  if (k === undefined || i === undefined || !isIntString(k) || !isIntString(i)) return null;
  return { k: BigInt(k), i: BigInt(i) };
}

/**
 * Validate a `g2-params-v10` object (phase1-rules-m1 §2, §10; phase1-rules-m2 §2;
 * phase1-rules-m3 §2; phase1-rules-m4 §2; phase1-rules-m5 §2; phase2-rules-m1 §2; phase3-rules-m1 §2;
 * phase3-rules-m3 §2): every field required,
 * exact field sets at every level, every constraint of §2. Settlement placement
 * (which also depends on the seed) is checked by generation. Throws
 * InvalidParamsError with stage "params".
 */
export function validateG2Params(v: unknown): G2Params {
  const bad = (msg: string): never => {
    throw new InvalidParamsError(`${G2_PARAMS_SCHEMA}: ${msg}`, 'params');
  };
  const section = (parent: Record<string, unknown>, name: string, fields: readonly string[]): Record<string, unknown> => {
    const o = parent[name];
    if (!isPlainObject(o) || !hasExactKeys(o, fields)) return bad(`${name} has unknown or missing fields`);
    return o;
  };
  const int = (o: Record<string, unknown>, path: string, field: string, min: bigint = 0n): bigint => {
    const value = o[field];
    if (!isIntString(value)) return bad(`${path}.${field} must be an IntString`);
    const n = BigInt(value);
    if (n < min) return bad(`${path}.${field} must be >= ${min.toString()}`);
    return n;
  };

  if (!isPlainObject(v)) return bad('not an object');
  if (!hasExactKeys(v, FIELDS)) return bad('unknown or missing field');
  if (v['schema'] !== G2_PARAMS_SCHEMA) return bad(`schema must be "${G2_PARAMS_SCHEMA}"`);

  // map
  const map = section(v, 'map', MAP_FIELDS);
  const width = int(map, 'map', 'width', 8n);
  const height = int(map, 'map', 'height', 8n);
  if (width * height > MAX_CELLS) return bad('map.width x map.height must not exceed 65536');
  const lattice = int(map, 'map', 'lattice', 1n);
  if (lattice > MAX_LATTICE) return bad('map.lattice must be <= 64');

  // calendar
  const calendar = section(v, 'calendar', CALENDAR_FIELDS);
  int(calendar, 'calendar', 'ticksPerDay', 1n);
  const daysPerSeason = int(calendar, 'calendar', 'daysPerSeason', 1n);
  // a year of zero days would make season(d) = (d mod 0) div daysPerSeason undefined
  const daysPerYear = int(calendar, 'calendar', 'daysPerYear', 1n);
  if (daysPerYear % daysPerSeason !== 0n) return bad('calendar.daysPerYear must be a multiple of calendar.daysPerSeason');
  const seasonsPerYear = divNonNeg(daysPerYear, daysPerSeason);

  // settlements and people
  const settlements = section(v, 'settlements', SETTLEMENT_FIELDS);
  const count = int(settlements, 'settlements', 'count', 1n);
  const radius = int(settlements, 'settlements', 'radius', 1n);
  const minSpacing = int(settlements, 'settlements', 'minSpacing');
  if (minSpacing < 2n * radius + 1n) return bad('settlements.minSpacing must be >= 2 x radius + 1');
  const npcs = int(v, 'params', 'npcsPerSettlement', 1n);
  if (count * npcs > MAX_NPCS) return bad('settlements.count x npcsPerSettlement must not exceed 1000');

  // starting holdings; the genesis total of each resource must be storable as an IntString
  const start = section(v, 'start', START_FIELDS);
  const grain = int(start, 'start', 'grain');
  const coin = int(start, 'start', 'coin');
  const toolsEvery = int(start, 'start', 'toolsEvery', 1n);

  // laws
  const laws = section(v, 'laws', LAW_FIELDS);
  for (const f of LAW_NUMBERS) int(laws, 'laws', f);
  int(laws, 'laws', 'toolLife', 1n);
  int(laws, 'laws', 'hungerMax', 1n);
  // phase1-rules-m2 §2
  int(laws, 'laws', 'sightRadius', 1n);
  int(laws, 'laws', 'ticksPerStep', 1n);
  int(laws, 'laws', 'restTicks', 1n);
  int(laws, 'laws', 'fatigueRecovery');
  // phase2-rules-m3 §2, §4
  int(laws, 'laws', 'fatigueMax', 1n);
  // the mine stock is oreMin + (draw mod oreSpan): mod 0 is undefined, and the largest stock must be storable
  const oreMin = int(laws, 'laws', 'oreMin');
  const oreSpan = int(laws, 'laws', 'oreSpan', 1n);
  if (oreMin + oreSpan - 1n > INT64_MAX) return bad('laws.oreMin + laws.oreSpan - 1 must not exceed 2^63-1');
  const seasons = laws['growingSeasons'];
  if (!Array.isArray(seasons)) return bad('laws.growingSeasons must be an array');
  let previous = -1n;
  for (const s of seasons as unknown[]) {
    if (!isIntString(s)) return bad('laws.growingSeasons must hold IntStrings');
    const n = BigInt(s);
    if (n >= seasonsPerYear) return bad('laws.growingSeasons must be < daysPerYear / daysPerSeason');
    if (n <= previous) return bad('laws.growingSeasons must be distinct and in ascending order');
    previous = n;
  }

  // principals: each maps to a non-empty set of generated person actors
  const principals = v['principals'];
  if (!isPlainObject(principals)) return bad('principals must be an object');
  for (const p of Object.keys(principals)) {
    if (!isId(p)) return bad('principal ids must be Ids');
    if (isSystemPrincipal(p)) return bad('principal ids starting with "sys/" are reserved');
    const actors = principals[p];
    if (!Array.isArray(actors) || actors.length === 0) return bad(`principals.${p} must be a non-empty array`);
    const seen = new Set<string>();
    for (const a of actors as unknown[]) {
      const person = typeof a === 'string' ? parsePersonId(a) : null;
      if (typeof a !== 'string' || person === null || person.k >= count || person.i >= npcs) {
        return bad(`principals.${p} must name generated person actors n/k/i`);
      }
      if (seen.has(a)) return bad(`principals.${p} contains a duplicate`);
      seen.add(a);
    }
  }

  // limits: as in profile v2 §4.1, plus mindBudget >= 1 (phase2-rules-m1 §2)
  const limits = section(v, 'limits', G2_LIMIT_FIELDS);
  for (const f of G2_LIMIT_FIELDS) int(limits, 'limits', f, 1n);

  // market and keep (phase1-rules-m3 §2)
  const market = section(v, 'market', MARKET_FIELDS);
  const amounts = (parent: Record<string, unknown>, name: string, min: bigint): Record<Traded, bigint> => {
    const o = section(parent, name, TRADED);
    return { grain: int(o, name, 'grain', min), ore: int(o, name, 'ore', min), tools: int(o, name, 'tools', min), wood: int(o, name, 'wood', min) };
  };
  const marketCoin = int(market, 'market', 'coin');
  const stock = amounts(market, 'stock', 0n);
  amounts(market, 'target', 1n);
  const price = amounts(market, 'price', 0n);
  const priceMin = int(market, 'market', 'priceMin', 1n);
  const priceMax = int(market, 'market', 'priceMax', 1n);
  for (const r of TRADED) {
    if (price[r] < priceMin || price[r] > priceMax) return bad(`market.price.${r} must lie in [priceMin, priceMax]`);
  }
  if (priceMin > priceMax) return bad('market.priceMin must not exceed market.priceMax');
  const bidPerMille = int(market, 'market', 'bidPerMille', 1n);
  if (bidPerMille > 1000n) return bad('market.bidPerMille must be <= 1000');
  int(market, 'market', 'maxTradeQty', 1n);
  // keep: the four traded resources, plus coin (phase2-rules-m4 §2), each >= 0
  const keep = section(v, 'keep', [...TRADED, 'coin']);
  for (const f of [...TRADED, 'coin']) int(keep, 'keep', f, 0n);

  // the genesis total of each resource (people and settlement markets) must be storable as an IntString
  const people = count * npcs;
  const toolsPerSettlement = divNonNeg(npcs - 1n, toolsEvery) + 1n; // NPCs i with i mod toolsEvery == 0
  const totals: [string, bigint][] = [
    ['coin', people * coin + count * marketCoin],
    ['grain', people * grain + count * stock.grain],
    ['ore', count * stock.ore],
    ['tools', count * (toolsPerSettlement + stock.tools)],
    ['wood', count * stock.wood],
  ];
  for (const [r, total] of totals) if (total > INT64_MAX) return bad(`the genesis total of ${r} must not exceed 2^63-1`);

  // background population, head tax, rumour (phase1-rules-m4 §2)
  const population = section(v, 'population', POPULATION_FIELDS);
  const popStart = int(population, 'population', 'start');
  const popMax = int(population, 'population', 'max');
  if (popStart > popMax) return bad('population.start must not exceed population.max');
  const grainPerMille = int(population, 'population', 'grainPerMille');
  const workPerMille = int(population, 'population', 'workPerMille');
  int(population, 'population', 'toolWearPerMille'); // intermediates are unbounded; toolAcc keeps ≤ 999
  int(population, 'population', 'woodPerBirth');
  const birthPerMille = int(population, 'population', 'birthPerMille');
  int(population, 'population', 'birthEveryDays', 1n);
  int(population, 'population', 'starveDays', 1n);
  const deathPerMille = int(population, 'population', 'deathPerMille');
  if (deathPerMille > 1000n) return bad('population.deathPerMille must be <= 1000');
  int(population, 'population', 'migrateDays', 1n);
  const migratePerMille = int(population, 'population', 'migratePerMille');
  if (migratePerMille > 1000n) return bad('population.migratePerMille must be <= 1000');
  // every product of the daily population arithmetic stays storable (phase1-rules-m4 §2)
  let perMille = 1000n;
  if (grainPerMille > perMille) perMille = grainPerMille;
  if (birthPerMille > perMille) perMille = birthPerMille;
  if (workPerMille > perMille) perMille = workPerMille; // phase1-rules-m5 §2
  if (count * popMax * perMille > INT64_MAX) return bad('settlements.count x population.max x max(grainPerMille, workPerMille, birthPerMille, 1000) must not exceed 2^63-1');
  // the tax (phase1-rules-m5 §2)
  const tax = section(v, 'tax', ['head', 'wealthPerMille']);
  int(tax, 'tax', 'head');
  const wealthPerMille = int(tax, 'tax', 'wealthPerMille');
  if (wealthPerMille > 1000n) return bad('tax.wealthPerMille must be <= 1000');
  const rumour = section(v, 'rumour', ['cellsPerDay']);
  int(rumour, 'rumour', 'cellsPerDay');
  // the bodies of external Muses (phase2-rules-m1 §2)
  const muse = section(v, 'muse', MUSE_FIELDS);
  int(muse, 'muse', 'lifespanTicks', 1n);
  int(muse, 'muse', 'hearRadius');
  const maxSpeechBytes = int(muse, 'muse', 'maxSpeechBytes', 1n);
  if (maxSpeechBytes > MAX_SPEECH_BYTES) return bad('muse.maxSpeechBytes must be <= 4096');
  int(muse, 'muse', 'maxRoutineRuns', 1n);
  // contracts (phase3-rules-m1 §2): 2 <= maxParties <= 16, 1 <= maxTerms <= 64, maxTicks >= 1, maxLivePerPrincipal >= 1
  const contract = section(v, 'contract', CONTRACT_FIELDS);
  const maxParties = int(contract, 'contract', 'maxParties', 2n);
  if (maxParties > 16n) return bad('contract.maxParties must be <= 16');
  const maxTerms = int(contract, 'contract', 'maxTerms', 1n);
  if (maxTerms > 64n) return bad('contract.maxTerms must be <= 64');
  const maxTicks = int(contract, 'contract', 'maxTicks', 1n);
  int(contract, 'contract', 'maxLivePerPrincipal', 1n);
  // research (phase3-rules-m3 §2): 0 <= lawPerMille <= 1000, 0 <= lawLossPerMille <= 1000, 1 <= maxLawQty <= maxExperimentQty,
  // 1 <= reviewTicks <= contract.maxTicks, 0 <= reviewPerStep <= contract.maxTicks
  const research = section(v, 'research', RESEARCH_FIELDS);
  if (int(research, 'research', 'lawPerMille') > 1000n) return bad('research.lawPerMille must be <= 1000');
  if (int(research, 'research', 'lawLossPerMille') > 1000n) return bad('research.lawLossPerMille must be <= 1000');
  if (int(research, 'research', 'maxLawQty', 1n) > MAX_EXPERIMENT_QTY) return bad(`research.maxLawQty must be <= maxExperimentQty ${MAX_EXPERIMENT_QTY.toString()}`);
  if (int(research, 'research', 'reviewTicks', 1n) > maxTicks) return bad('research.reviewTicks must be <= contract.maxTicks');
  if (int(research, 'research', 'reviewPerStep') > maxTicks) return bad('research.reviewPerStep must be <= contract.maxTicks');
  return v as G2Params;
}

/** The integers of validated g2 Parameters. */
export type G2Numbers = {
  readonly width: bigint;
  readonly height: bigint;
  readonly lattice: bigint;
  readonly ticksPerDay: bigint;
  readonly daysPerYear: bigint;
  readonly daysPerSeason: bigint;
  readonly count: bigint;
  readonly radius: bigint;
  readonly minSpacing: bigint;
  readonly npcs: bigint;
  readonly startGrain: bigint;
  readonly startCoin: bigint;
  readonly toolsEvery: bigint;
  readonly fieldCap: bigint;
  readonly fieldGrowth: bigint;
  readonly timberCap: bigint;
  readonly timberGrowth: bigint;
  readonly oreMin: bigint;
  readonly oreSpan: bigint;
  readonly yieldField: bigint;
  readonly yieldWood: bigint;
  readonly yieldOre: bigint;
  readonly toolBonus: bigint;
  readonly toolLife: bigint;
  readonly hungerMax: bigint;
  readonly sightRadius: bigint;
  readonly ticksPerStep: bigint;
  readonly restTicks: bigint;
  readonly fatigueRecovery: bigint;
  readonly stepCost: bigint;
  /** phase2-rules-m3 §2, §4: from this fatigue on, WORK and CRAFT fail EXHAUSTED. */
  readonly fatigueMax: bigint;
  readonly marketCoin: bigint;
  readonly stock: Readonly<Record<Traded, bigint>>;
  readonly target: Readonly<Record<Traded, bigint>>;
  readonly price: Readonly<Record<Traded, bigint>>;
  readonly priceMin: bigint;
  readonly priceMax: bigint;
  readonly bidPerMille: bigint;
  readonly maxTradeQty: bigint;
  readonly keep: Readonly<Record<Traded, bigint>>;
  /** phase2-rules-m4 §2, §3: the coin a purchase for gain leaves in hand (spendable = max(0, coin − keepCoin)). */
  readonly keepCoin: bigint;
  /** phase1-rules-m4 §2. */
  readonly popStart: bigint;
  readonly popMax: bigint;
  readonly grainPerMille: bigint;
  /** phase1-rules-m5 §2, §4a. */
  readonly workPerMille: bigint;
  /** phase1-rules-m5 §4b. */
  readonly toolWearPerMille: bigint;
  readonly woodPerBirth: bigint;
  readonly birthPerMille: bigint;
  readonly birthEveryDays: bigint;
  readonly starveDays: bigint;
  readonly deathPerMille: bigint;
  readonly migrateDays: bigint;
  readonly migratePerMille: bigint;
  /** phase1-rules-m5 §2: the head part of the daily tax (the name of M4's flat tax, kept). */
  readonly tax: bigint;
  /** phase1-rules-m5 §2: the wealth part of the daily tax, per mille of the coin held. */
  readonly wealthPerMille: bigint;
  readonly cellsPerDay: bigint;
  /** phase2-rules-m1 §2, §3: the tick budget of the mind pool. */
  readonly mindBudget: bigint;
  /** phase2-rules-m1 §2. */
  readonly lifespanTicks: bigint;
  readonly hearRadius: bigint;
  readonly maxSpeechBytes: bigint;
  readonly maxRoutineRuns: bigint;
  /** phase3-rules-m1 §2. */
  readonly maxParties: bigint;
  readonly maxTerms: bigint;
  readonly maxTicks: bigint;
  readonly maxLivePerPrincipal: bigint;
  /** phase3-rules-m3 §2. */
  readonly lawPerMille: bigint;
  readonly lawLossPerMille: bigint;
  readonly maxLawQty: bigint;
  readonly reviewTicks: bigint;
  readonly reviewPerStep: bigint;
  /** growingSeasons as integers, ascending. */
  readonly growingSeasons: readonly bigint[];
};

const numbersMemo = new WeakMap<G2Params, G2Numbers>();

function tradedOf(o: { readonly grain: string; readonly ore: string; readonly tools: string; readonly wood: string }): Record<Traded, bigint> {
  return { grain: BigInt(o.grain), ore: BigInt(o.ore), tools: BigInt(o.tools), wood: BigInt(o.wood) };
}

/** The integers of g2 Parameters (validated on first use, then memoized per params object). */
export function g2Numbers(params: G2Params): G2Numbers {
  let n = numbersMemo.get(params);
  if (n === undefined) {
    validateG2Params(params);
    const laws = params.laws;
    n = {
      width: BigInt(params.map.width),
      height: BigInt(params.map.height),
      lattice: BigInt(params.map.lattice),
      ticksPerDay: BigInt(params.calendar.ticksPerDay),
      daysPerYear: BigInt(params.calendar.daysPerYear),
      daysPerSeason: BigInt(params.calendar.daysPerSeason),
      count: BigInt(params.settlements.count),
      radius: BigInt(params.settlements.radius),
      minSpacing: BigInt(params.settlements.minSpacing),
      npcs: BigInt(params.npcsPerSettlement),
      startGrain: BigInt(params.start.grain),
      startCoin: BigInt(params.start.coin),
      toolsEvery: BigInt(params.start.toolsEvery),
      fieldCap: BigInt(laws.fieldCap),
      fieldGrowth: BigInt(laws.fieldGrowth),
      timberCap: BigInt(laws.timberCap),
      timberGrowth: BigInt(laws.timberGrowth),
      oreMin: BigInt(laws.oreMin),
      oreSpan: BigInt(laws.oreSpan),
      yieldField: BigInt(laws.yieldField),
      yieldWood: BigInt(laws.yieldWood),
      yieldOre: BigInt(laws.yieldOre),
      toolBonus: BigInt(laws.toolBonus),
      toolLife: BigInt(laws.toolLife),
      hungerMax: BigInt(laws.hungerMax),
      sightRadius: BigInt(laws.sightRadius),
      ticksPerStep: BigInt(laws.ticksPerStep),
      restTicks: BigInt(laws.restTicks),
      fatigueRecovery: BigInt(laws.fatigueRecovery),
      stepCost: BigInt(laws.stepCost),
      fatigueMax: BigInt(laws.fatigueMax),
      marketCoin: BigInt(params.market.coin),
      stock: tradedOf(params.market.stock),
      target: tradedOf(params.market.target),
      price: tradedOf(params.market.price),
      priceMin: BigInt(params.market.priceMin),
      priceMax: BigInt(params.market.priceMax),
      bidPerMille: BigInt(params.market.bidPerMille),
      maxTradeQty: BigInt(params.market.maxTradeQty),
      keep: tradedOf(params.keep),
      keepCoin: BigInt(params.keep.coin),
      popStart: BigInt(params.population.start),
      popMax: BigInt(params.population.max),
      grainPerMille: BigInt(params.population.grainPerMille),
      workPerMille: BigInt(params.population.workPerMille),
      toolWearPerMille: BigInt(params.population.toolWearPerMille),
      woodPerBirth: BigInt(params.population.woodPerBirth),
      birthPerMille: BigInt(params.population.birthPerMille),
      birthEveryDays: BigInt(params.population.birthEveryDays),
      starveDays: BigInt(params.population.starveDays),
      deathPerMille: BigInt(params.population.deathPerMille),
      migrateDays: BigInt(params.population.migrateDays),
      migratePerMille: BigInt(params.population.migratePerMille),
      tax: BigInt(params.tax.head),
      wealthPerMille: BigInt(params.tax.wealthPerMille),
      cellsPerDay: BigInt(params.rumour.cellsPerDay),
      mindBudget: BigInt(params.limits.mindBudget),
      lifespanTicks: BigInt(params.muse.lifespanTicks),
      hearRadius: BigInt(params.muse.hearRadius),
      maxSpeechBytes: BigInt(params.muse.maxSpeechBytes),
      maxRoutineRuns: BigInt(params.muse.maxRoutineRuns),
      maxParties: BigInt(params.contract.maxParties),
      maxTerms: BigInt(params.contract.maxTerms),
      maxTicks: BigInt(params.contract.maxTicks),
      maxLivePerPrincipal: BigInt(params.contract.maxLivePerPrincipal),
      lawPerMille: BigInt(params.research.lawPerMille),
      lawLossPerMille: BigInt(params.research.lawLossPerMille),
      maxLawQty: BigInt(params.research.maxLawQty),
      reviewTicks: BigInt(params.research.reviewTicks),
      reviewPerStep: BigInt(params.research.reviewPerStep),
      growingSeasons: laws.growingSeasons.map((s) => BigInt(s)),
    };
    numbersMemo.set(params, n);
  }
  return n;
}
