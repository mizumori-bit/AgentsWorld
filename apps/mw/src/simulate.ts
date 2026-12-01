// `mw simulate`: accelerated runs of g2 worlds with the monitor (docs/design/phase1-observation.md §1, §4).
//
// Each seed's world is generated, then advanced one world-day at a time with core's
// `simulate` (no commits are made), and handed to @mw/monitor at every day boundary.
// The monitor's day reports and chronicle go to one JSON file per seed, written as the
// run goes; a summary of every seed goes to summary.json. Nothing here is a world: no
// database is created and no decision provider exists on this path (external calls: 0).
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isHex64 } from '@mw/canon';
import { defaultRegistry, genesis, isG2Params, makeWorldEnv, paramsDigestOf, simulate } from '@mw/core';
import type { G2Params, RuleRegistry, WorldState } from '@mw/core';
import { WorldMonitor } from '@mw/monitor';
import type { ChronicleEvent, DayReport, Distribution } from '@mw/monitor';

export type SimulateOptions = {
  readonly params: unknown;
  readonly seeds: readonly string[];
  readonly years: number;
  /** Run this many world-days instead of whole years (short runs, tests). */
  readonly days?: number;
  readonly outDir: string;
  /** Keep the day report of every `every`-th day in the seed file (the last day is always kept). Default 1. */
  readonly every?: number;
  /** Run each seed this many times and compare the roots at every year end (determinism). Default 1. */
  readonly repeat?: number;
  readonly registry?: RuleRegistry;
  /** Progress lines (stderr in the CLI). */
  readonly onProgress?: (line: string) => void;
};

export type YearRoot = { readonly year: number; readonly tick: string; readonly stateRoot: string; readonly controlRoot: string };

export type Processing = { readonly simulateMs: number; readonly monitorMs: number; readonly heapMB: number; readonly rssMB: number };

type Series = { min: number; max: number; sum: number; n: number; zeroDays: number };
type SeriesSummary = { readonly min: number; readonly max: number; readonly mean: number };

export type SeedSummary = {
  readonly seed: string;
  readonly file: string;
  readonly ok: boolean;
  /** Set when the world could not be generated or the run failed. */
  readonly error: string | null;
  readonly days: number;
  readonly wallSeconds: number;
  readonly processing: { readonly msPerDay: { readonly mean: number; readonly p50: number; readonly p95: number; readonly max: number }; readonly monitorMsPerDayMean: number; readonly maxHeapMB: number; readonly maxRssMB: number };
  readonly yearlyRoots: readonly YearRoot[];
  readonly finalRoot: YearRoot | null;
  readonly determinism: { readonly runs: number; readonly identical: boolean | null; readonly firstDifferentYear: number | null };
  readonly invariants: { readonly heldEveryDay: boolean; readonly firstProblemDay: string | null; readonly problems: readonly string[] };
  readonly externalCalls: number;
  readonly final: DayReport['settlements'];
  readonly npcs: DayReport['npcs'];
  readonly regions: readonly {
    readonly settlementId: string;
    readonly population: { readonly min: number; readonly max: number; readonly mean: number; readonly daysAtZero: number };
    readonly grainPrice: SeriesSummary;
    readonly marketCoin: SeriesSummary;
    /** The market's prices and stock of each traded resource over the run. */
    readonly prices: { readonly [resource: string]: SeriesSummary };
    readonly stock: { readonly [resource: string]: SeriesSummary };
    readonly mindOrdersByHome: number;
  }[];
  /** How the coin is spread: the NPCs' share of all coin (per mille) and the Gini of their coin (days with NPC coin only). */
  readonly coin: { readonly npcSharePerMille: SeriesSummary; readonly npcGiniPerMille: SeriesSummary & { readonly days: number } };
  readonly activity: {
    readonly mindOrders: { readonly [kind: string]: number };
    readonly mindOutcomes: { readonly [outcome: string]: number };
    readonly intents: { readonly set: number; readonly delivered: number; readonly endedUndelivered: number };
    /** Inter-settlement deliveries (sales at another settlement than where bought), by "from>to resource". */
    readonly deliveries: { readonly total: number; readonly byRoute: { readonly [route: string]: number } };
  };
  readonly resources: DayReport['resources'] | null;
  readonly chronicle: { readonly [kind: string]: number };
  readonly rows: { readonly first: { readonly [table: string]: string }; readonly last: { readonly [table: string]: string } };
};

/** An output file of the run exists already (a request error: nothing was run). */
export class TargetExistsError extends Error {}

export type SimulateResult = { readonly outDir: string; readonly summaryFile: string; readonly seeds: readonly SeedSummary[] };

const MB = 1024 * 1024;

/** A seed given on the command line: a Hex64, or a decimal integer written as 64 hex digits ("1" → 0…01, the G2 fixture seed). */
export function seedOf(text: string): string | null {
  if (isHex64(text)) return text;
  if (!/^(0|[1-9][0-9]{0,76})$/.test(text)) return null;
  const hex = BigInt(text).toString(16);
  return hex.length > 64 ? null : hex.padStart(64, '0');
}

function series(): Series {
  return { min: Infinity, max: -Infinity, sum: 0, n: 0, zeroDays: 0 };
}

function add(s: Series, v: number): void {
  s.min = Math.min(s.min, v);
  s.max = Math.max(s.max, v);
  s.sum += v;
  s.n += 1;
  if (v === 0) s.zeroDays += 1;
}

const round = (v: number, places = 2): number => Math.round(v * 10 ** places) / 10 ** places;

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1] ?? 0;
}

function bump(map: Map<string, number>, key: string, by: number): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

/**
 * Advance the world `days` days with simulate only, collecting the roots at every year end and,
 * last, at the end of the run (the determinism re-run).
 */
function rootsOnly(start: WorldState, env: ReturnType<typeof makeWorldEnv>, params: G2Params, days: number): YearRoot[] {
  const ticksPerDay = BigInt(params.calendar.ticksPerDay);
  const daysPerYear = Number(params.calendar.daysPerYear);
  const roots: YearRoot[] = [];
  let state = start;
  for (let d = 1; d <= days; d++) {
    state = simulate(state, env, ticksPerDay);
    if (d % daysPerYear === 0) roots.push({ year: d / daysPerYear, tick: state.get('clock', 'clock')?.tick ?? '?', stateRoot: state.stateRoot, controlRoot: state.controlRoot });
  }
  roots.push({ year: days / daysPerYear, tick: state.get('clock', 'clock')?.tick ?? '?', stateRoot: state.stateRoot, controlRoot: state.controlRoot });
  return roots;
}

function runSeed(seed: string, params: G2Params, options: SimulateOptions, file: string): SeedSummary {
  const registry = options.registry ?? defaultRegistry();
  const every = Math.max(1, options.every ?? 1);
  const daysPerYear = Number(params.calendar.daysPerYear);
  const ticksPerDay = BigInt(params.calendar.ticksPerDay);
  const days = options.days ?? Math.round(options.years * daysPerYear);
  const progress = options.onProgress ?? ((): void => undefined);
  const started = performance.now();
  const failed = (error: string): SeedSummary => ({
    seed,
    file,
    ok: false,
    error,
    days: 0,
    wallSeconds: round((performance.now() - started) / 1000),
    processing: { msPerDay: { mean: 0, p50: 0, p95: 0, max: 0 }, monitorMsPerDayMean: 0, maxHeapMB: 0, maxRssMB: 0 },
    yearlyRoots: [],
    finalRoot: null,
    determinism: { runs: 0, identical: null, firstDifferentYear: null },
    invariants: { heldEveryDay: false, firstProblemDay: null, problems: [] },
    externalCalls: 0,
    final: [],
    npcs: { count: '0', coin: emptyDist(), value: emptyDist(), hunger: emptyDist(), knownMarkets: emptyDist() },
    regions: [],
    coin: { npcSharePerMille: { min: 0, max: 0, mean: 0 }, npcGiniPerMille: { min: 0, max: 0, mean: 0, days: 0 } },
    activity: { mindOrders: {}, mindOutcomes: {}, intents: { set: 0, delivered: 0, endedUndelivered: 0 }, deliveries: { total: 0, byRoute: {} } },
    resources: null,
    chronicle: {},
    rows: { first: {}, last: {} },
  });

  let env: ReturnType<typeof makeWorldEnv>;
  let start: WorldState;
  try {
    env = makeWorldEnv(seed, params, registry);
    start = genesis(env).state;
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }

  const fd = openSync(file, 'wx');
  const write = (text: string): void => {
    writeSync(fd, text);
  };
  const monitor = new WorldMonitor(params, start);
  const yearlyRoots: YearRoot[] = [];
  const msPerDay: number[] = [];
  let monitorMs = 0;
  let maxHeap = 0;
  let maxRss = 0;
  let firstProblemDay: string | null = null;
  let problems: readonly string[] = [];
  type Region = { pop: Series; grain: Series; coin: Series; prices: Map<string, Series>; stock: Map<string, Series> };
  const regions = new Map<string, Region>();
  const byHome = new Map<string, number>();
  const kinds = new Map<string, number>();
  const outcomes = new Map<string, number>();
  const intents = { set: 0, delivered: 0, endedUndelivered: 0 };
  const routes = new Map<string, number>();
  const npcShare = series();
  const npcGini = series();
  const homeOf = new Map(start.rows('npc').map((n) => [n.actorId, n.home]));
  let last: DayReport | null = null;
  let firstRows: { [table: string]: string } = {};
  let finalRoot: YearRoot;
  try {
    write(
      `{"schema":"mw-simulate-v1","seed":${JSON.stringify(seed)},"paramsDigest":${JSON.stringify(paramsDigestOf(params))},` +
        `"rules":${JSON.stringify(start.get('rules', 'rules')?.rules ?? null)},"years":${String(options.years)},"days":${String(days)},"every":${String(every)},"daily":[`,
    );
    let state = start;
    let wroteDay = false;
    for (let d = 1; d <= days; d++) {
      const t0 = performance.now();
      state = simulate(state, env, ticksPerDay);
      const t1 = performance.now();
      const report = monitor.observeDay(state);
      const t2 = performance.now();
      const mem = process.memoryUsage();
      maxHeap = Math.max(maxHeap, mem.heapUsed);
      maxRss = Math.max(maxRss, mem.rss);
      msPerDay.push(t1 - t0);
      monitorMs += t2 - t1;
      if (d === 1) firstRows = report.rows;
      if (!report.invariants.resources || !report.invariants.population || !report.invariants.nonNegative || !report.invariants.prices) {
        if (firstProblemDay === null) {
          firstProblemDay = report.day;
          problems = report.invariants.problems;
        }
      }
      for (const s of report.settlements) {
        const r: Region = regions.get(s.settlementId) ?? { pop: series(), grain: series(), coin: series(), prices: new Map<string, Series>(), stock: new Map<string, Series>() };
        add(r.pop, Number(s.population));
        add(r.grain, Number(s.market.prices.grain));
        add(r.coin, Number(s.market.coin));
        for (const [resource, v] of Object.entries(s.market.prices)) {
          const p = r.prices.get(resource) ?? series();
          add(p, Number(v));
          r.prices.set(resource, p);
        }
        for (const [resource, v] of Object.entries(s.market.stock)) {
          const q = r.stock.get(resource) ?? series();
          add(q, Number(v));
          r.stock.set(resource, q);
        }
        regions.set(s.settlementId, r);
      }
      const coinTotal = Number(report.resources.coin.total);
      const npcCoin = Number(report.npcs.coin.sum);
      add(npcShare, coinTotal === 0 ? 0 : Math.round((1000 * npcCoin) / coinTotal));
      if (npcCoin > 0) add(npcGini, Number(report.npcs.coin.giniPerMille));
      for (const x of report.activity.deliveries) bump(routes, `${x.from}>${x.to} ${x.resource}`, 1);
      for (const [k, v] of Object.entries(report.activity.mindOrders.byKind)) bump(kinds, k, Number(v));
      const o = report.activity.mindOutcomes;
      bump(outcomes, 'completed', Number(o.completed));
      bump(outcomes, 'expired', Number(o.expired));
      bump(outcomes, 'cancelled', Number(o.cancelled));
      for (const [reason, v] of Object.entries(o.failed)) bump(outcomes, `failed:${reason}`, Number(v));
      intents.set += Number(report.activity.intents.set);
      intents.delivered += Number(report.activity.intents.delivered);
      intents.endedUndelivered += Number(report.activity.intents.endedUndelivered);
      if (d % daysPerYear === 0) {
        yearlyRoots.push({ year: d / daysPerYear, tick: report.tick, stateRoot: state.stateRoot, controlRoot: state.controlRoot });
        const pops = report.settlements.map((s) => s.population).join('/');
        progress(`seed ${seed.slice(-8)} year ${String(d / daysPerYear)}: population ${pops}, ${String(round(msPerDay.slice(-daysPerYear).reduce((a, b) => a + b, 0) / daysPerYear))} ms/day, heap ${String(Math.round(mem.heapUsed / MB))} MB`);
      }
      if (d % every === 0 || d === days) {
        const processing: Processing = { simulateMs: round(t1 - t0, 3), monitorMs: round(t2 - t1, 3), heapMB: round(mem.heapUsed / MB, 1), rssMB: round(mem.rss / MB, 1) };
        write(`${wroteDay ? ',' : ''}${JSON.stringify({ ...report, processing })}`);
        wroteDay = true;
      }
      last = report;
    }
    // orders of each home settlement's NPCs over the whole run (orders are never removed)
    for (const o of state.rows('order')) if (o.issuer[0] === 'sys/mind') bump(byHome, homeOf.get(o.actorId) ?? '?', 1);
    finalRoot = { year: days / daysPerYear, tick: state.get('clock', 'clock')?.tick ?? '?', stateRoot: state.stateRoot, controlRoot: state.controlRoot };
    write(`],"yearlyRoots":${JSON.stringify(yearlyRoots)},"finalRoot":${JSON.stringify(finalRoot)},"chronicle":${JSON.stringify(monitor.chronicle)}}\n`);
  } finally {
    closeSync(fd);
  }

  // the determinism check: the same seed again, roots at every year end
  let determinism: SeedSummary['determinism'] = { runs: 1, identical: null, firstDifferentYear: null };
  const repeat = Math.max(1, options.repeat ?? 1);
  for (let run = 2; run <= repeat; run++) {
    const again = rootsOnly(genesis(makeWorldEnv(seed, params, registry)).state, env, params, days);
    const first: readonly YearRoot[] = [...yearlyRoots, finalRoot];
    const differs = (r: YearRoot, i: number): boolean => {
      const f = first.at(i);
      return f === undefined || r.stateRoot !== f.stateRoot || r.controlRoot !== f.controlRoot;
    };
    const diff = again.findIndex(differs);
    const identical = diff === -1 && again.length === first.length;
    determinism = { runs: run, identical: determinism.identical === false ? false : identical, firstDifferentYear: determinism.firstDifferentYear ?? (identical ? null : (again[diff]?.year ?? null)) };
    progress(`seed ${seed.slice(-8)} re-run ${String(run)}: roots at every year end and at the end ${identical ? 'identical' : 'DIFFER'}`);
  }

  const sorted = [...msPerDay].sort((a, b) => a - b);
  const mean = (s: Series): number => (s.n === 0 ? 0 : round(s.sum / s.n));
  const summaryOf = (s: Series): SeriesSummary => (s.n === 0 ? { min: 0, max: 0, mean: 0 } : { min: s.min, max: s.max, mean: mean(s) });
  const byResource = (m: Map<string, Series>): { [resource: string]: SeriesSummary } => Object.fromEntries([...m.entries()].map(([k, s]) => [k, summaryOf(s)]));
  return {
    seed,
    file,
    ok: true,
    error: null,
    days,
    wallSeconds: round((performance.now() - started) / 1000),
    processing: {
      msPerDay: { mean: round(msPerDay.reduce((a, b) => a + b, 0) / Math.max(1, msPerDay.length)), p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), max: round(sorted.at(-1) ?? 0) },
      monitorMsPerDayMean: round(monitorMs / Math.max(1, days)),
      maxHeapMB: round(maxHeap / MB, 1),
      maxRssMB: round(maxRss / MB, 1),
    },
    yearlyRoots,
    finalRoot,
    determinism,
    invariants: { heldEveryDay: firstProblemDay === null, firstProblemDay, problems },
    externalCalls: 0,
    final: last?.settlements ?? [],
    npcs: last?.npcs ?? { count: '0', coin: emptyDist(), value: emptyDist(), hunger: emptyDist(), knownMarkets: emptyDist() },
    regions: [...regions.entries()].map(([settlementId, r]) => ({
      settlementId,
      population: { min: r.pop.min, max: r.pop.max, mean: mean(r.pop), daysAtZero: r.pop.zeroDays },
      grainPrice: summaryOf(r.grain),
      marketCoin: summaryOf(r.coin),
      prices: byResource(r.prices),
      stock: byResource(r.stock),
      mindOrdersByHome: byHome.get(settlementId) ?? 0,
    })),
    coin: { npcSharePerMille: summaryOf(npcShare), npcGiniPerMille: { ...summaryOf(npcGini), days: npcGini.n } },
    activity: {
      mindOrders: Object.fromEntries(kinds),
      mindOutcomes: Object.fromEntries([...outcomes.entries()].sort()),
      intents,
      deliveries: { total: [...routes.values()].reduce((a, b) => a + b, 0), byRoute: Object.fromEntries([...routes.entries()].sort()) },
    },
    resources: last?.resources ?? null,
    chronicle: Object.fromEntries(
      [...monitor.chronicle.reduce((m: Map<string, number>, e: ChronicleEvent) => m.set(e.kind, (m.get(e.kind) ?? 0) + 1), new Map<string, number>()).entries()].sort(),
    ),
    rows: { first: firstRows, last: last?.rows ?? {} },
  };
}

function emptyDist(): Distribution {
  return { count: '0', min: '0', median: '0', max: '0', sum: '0', giniPerMille: '0' };
}

/**
 * Run every seed for `years` world-years and write `<outDir>/seed-<seed>.json` per seed and
 * `<outDir>/summary.json`. Throws when the Parameters are not those of a g2 world or a seed
 * file exists already. A seed whose world cannot be generated is reported, not thrown.
 */
export function runSimulation(options: SimulateOptions): SimulateResult {
  const params = makeWorldEnv('0'.repeat(64), options.params, options.registry ?? defaultRegistry()).params;
  if (!isG2Params(params)) throw new TypeError('simulate runs g2 worlds only (Parameters g2-params-*)');
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const files = options.seeds.map((seed) => join(outDir, `seed-${seed}.json`));
  const summaryFile = join(outDir, 'summary.json');
  for (const f of [...files, summaryFile]) if (existsSync(f)) throw new TargetExistsError(`${f} exists already; simulate never overwrites`);
  const seeds: SeedSummary[] = [];
  options.seeds.forEach((seed, i) => {
    seeds.push(runSeed(seed, params, options, files[i] ?? ''));
  });
  const fd = openSync(summaryFile, 'wx');
  try {
    writeSync(
      fd,
      `${JSON.stringify(
        {
          schema: 'mw-simulate-summary-v1',
          paramsDigest: paramsDigestOf(params),
          years: options.years,
          machine: { node: process.version, platform: `${process.platform}-${process.arch}` },
          seeds,
        },
        null,
        1,
      )}\n`,
    );
  } finally {
    closeSync(fd);
  }
  return { outDir, summaryFile, seeds };
}
