import { INT64_MAX, divNonNeg, isId, isIntString } from '@mw/canon';
import { InvalidParamsError } from '../errors.ts';
import { LIMIT_FIELDS, hasExactKeys, isPlainObject, isSystemPrincipal } from '../params-common.ts';
import type { G2Params } from '../types.ts';

/** Schema name of the g2 Parameters (phase1-rules-m2 §2; g2-params-v1 of M1 is not accepted any more). */
export const G2_PARAMS_SCHEMA = 'g2-params-v2';

/** The five resources of g2, in ascending byte order (phase1-rules-m1 §3.5). */
export const G2_RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood'] as const;
export type G2Resource = (typeof G2_RESOURCES)[number];

const FIELDS = ['schema', 'map', 'calendar', 'settlements', 'npcsPerSettlement', 'start', 'laws', 'principals', 'limits'];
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
 * Validate a `g2-params-v2` object (phase1-rules-m1 §2, §10 with the laws of
 * phase1-rules-m2 §2): every field required,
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
  int(start, 'start', 'toolsEvery', 1n);
  if (count * npcs * grain > INT64_MAX) return bad('the genesis total of grain must not exceed 2^63-1');
  if (count * npcs * coin > INT64_MAX) return bad('the genesis total of coin must not exceed 2^63-1');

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

  // limits: as in profile v2 §4.1
  const limits = section(v, 'limits', LIMIT_FIELDS);
  for (const f of LIMIT_FIELDS) int(limits, 'limits', f, 1n);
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
  /** growingSeasons as integers, ascending. */
  readonly growingSeasons: readonly bigint[];
};

const numbersMemo = new WeakMap<G2Params, G2Numbers>();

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
      growingSeasons: laws.growingSeasons.map((s) => BigInt(s)),
    };
    numbersMemo.set(params, n);
  }
  return n;
}
