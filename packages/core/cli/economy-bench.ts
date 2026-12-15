// Calibration bench for the g2 economy (docs/design/phase2-economy.md, phase2-rules-m4 §7). Not a rule, not a
// world: it drives g2 worlds in memory through the registered rules (r14), samples them once a day and
// computes the goals E1–E6 of phase2-economy §2 (E1 relative to the money supply, plus the old absolute E1
// and E2 relative to the start coin). Variants change the Parameters only. With --muse, a scripted Muse (one
// body incarnated at s/0) plays a simple policy through the pure transitions (accept / config-v1), without
// the gateway. With --diag, the NPCs' thinks are rebuilt from the records (economy-diag.ts).
//
//   npx tsx packages/core/cli/economy-bench.ts --variant base --seeds 1,2,3 --years 3 [--muse] [--series] [--diag]
//       [--set tax.head=1 --set market.coin=200 ...] [--out DIR]
//
// --variant names a preset (or "+"-joined presets) of Parameters patches, applied to fixtures/g2/params.json
// in order, then every --set path=value (an IntString leaf). Writes DIR/<variant>.json (per-seed metrics,
// optional daily series and diagnostics) and prints a one-line summary per seed.
/* eslint-disable @typescript-eslint/no-non-null-assertion -- a bench: lookups of rows the rules guarantee */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { accept, availableStock, defaultRegistry, g2Numbers, genesis, incarnate, makeWorldEnv, perceive, tick } from '../src/index.ts';
import type { CommitBundle, G2Env, G2Params, Op, Stage, WorldState } from '../src/index.ts';
import { marketDepth } from '../src/r14/ops.ts';
import { TradeDiag } from './economy-diag.ts';

const G2_FIXTURE: unknown = JSON.parse(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url), 'utf8'));

const TRADED = ['grain', 'ore', 'tools', 'wood'] as const;
type Traded = (typeof TRADED)[number];

// ---------------------------------------------------------------------------
// variants: Parameters only
// ---------------------------------------------------------------------------

type Variant = { readonly name: string; readonly params: G2Params };

/** Presets of Parameters patches (each a function of the Parameters so far). */
const PRESETS: { readonly [k: string]: (p: G2Params) => G2Params } = {
  /** the head tax of r9 (1 coin a day) */
  H1: (p) => ({ ...p, tax: { ...p.tax, head: '1' } }),
  /** the money supply of r9: genesis coin and keep.coin ÷ 10 */
  G1: (p) => ({
    ...p,
    market: { ...p.market, coin: (BigInt(p.market.coin) / 10n).toString() },
    start: { ...p.start, coin: (BigInt(p.start.coin) / 10n).toString() },
    keep: { ...p.keep, coin: (BigInt(p.keep.coin) / 10n).toString() },
  }),
  /** wealth tax rates */
  W10: (p) => ({ ...p, tax: { ...p.tax, wealthPerMille: '10' } }),
  W40: (p) => ({ ...p, tax: { ...p.tax, wealthPerMille: '40' } }),
};

/** Set one IntString leaf of the Parameters by a dotted path. */
function setLeaf(p: G2Params, path: string, value: string): G2Params {
  const keys = path.split('.');
  const put = (o: unknown, i: number): unknown => {
    if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new Error(`--set ${path}: not an object at ${keys.slice(0, i).join('.')}`);
    const k = keys[i]!;
    const rec = o as Record<string, unknown>;
    if (!(k in rec)) throw new Error(`--set ${path}: no field ${k}`);
    return { ...rec, [k]: i === keys.length - 1 ? value : put(rec[k], i + 1) };
  };
  return put(p, 0) as G2Params;
}

function variantOf(name: string, sets: readonly string[]): Variant {
  let params = G2_FIXTURE as G2Params;
  for (const part of name.split('+')) {
    if (part === 'base') continue;
    const preset = PRESETS[part];
    if (preset === undefined) throw new Error(`unknown preset ${part} (known: base, ${Object.keys(PRESETS).join(', ')})`);
    params = preset(params);
  }
  for (const s of sets) {
    const eq = s.indexOf('=');
    if (eq < 1) throw new Error(`--set ${s}: expected path=value`);
    params = setLeaf(params, s.slice(0, eq), s.slice(eq + 1));
  }
  return { name: sets.length === 0 ? name : `${name}+${sets.join('+')}`, params };
}

// ---------------------------------------------------------------------------
// the scripted Muse (E5)
// ---------------------------------------------------------------------------

const PRINCIPAL = 'pMuse';
type Known = { x: string; y: string; prices: Record<Traded, bigint>; bidDepth: Record<Traded, bigint>; askDepth: Record<Traded, bigint>; seenAt: bigint };
type Sale = { day: number; resource: string; qty: string; at: string; coin: string };

class ScriptedMuse {
  readonly actorId: string;
  readonly known = new Map<string, Known>();
  readonly sales: Sale[] = [];
  readonly coinByQuarter: string[] = [];
  readonly log: string[] = [];
  maxHunger = 0n;
  hungryDays = 0;
  #key = 0;
  #away: { readonly until: bigint } | null = null;
  readonly #n: { ticksPerDay: bigint; ticksPerStep: bigint; fatigueMax: bigint; maxTradeQty: bigint; bidPerMille: bigint };

  readonly env: G2Env;

  constructor(env: G2Env, actorId: string) {
    this.env = env;
    this.actorId = actorId;
    const p = env.params;
    this.#n = {
      ticksPerDay: BigInt(p.calendar.ticksPerDay),
      ticksPerStep: BigInt(p.laws.ticksPerStep),
      fatigueMax: BigInt(p.laws.fatigueMax),
      maxTradeQty: BigInt(p.market.maxTradeQty),
      bidPerMille: BigInt(p.market.bidPerMille),
    };
  }

  #bid(ask: bigint): bigint {
    const b = (ask * this.#n.bidPerMille) / 1000n;
    return b > 1n ? b : 1n;
  }

  #hold(state: WorldState, r: string): bigint {
    return BigInt(state.get('balance', [this.actorId, r])?.qty ?? '0');
  }

  /** Away for 10–20 days, four times a year (a fixed schedule, so runs are comparable). */
  #awayAt(day: bigint): bigint | null {
    const d = day % 360n;
    const starts: readonly (readonly [bigint, bigint])[] = [
      [60n, 12n],
      [150n, 18n],
      [240n, 10n],
      [330n, 15n],
    ];
    for (const [s, len] of starts) if (d === s) return len;
    return null;
  }

  #submit(state: WorldState, body: object): WorldState {
    const r = accept(state, this.env, PRINCIPAL, JSON.stringify(body));
    if (r.code === 'ACCEPTED') return r.state;
    this.log.push(`${state.head().tick}: ${r.code} ${'detail' in r ? r.detail : ''}`);
    return state;
  }

  #command(state: WorldState, plan: Stage[]): WorldState {
    const span = plan.reduce((s, st) => s + BigInt(st.after), 0n);
    const t = BigInt(state.head().tick);
    const ready = BigInt(state.get('body', this.actorId)?.readyTick ?? '0');
    const start = ready > t + 1n ? ready : t + 1n;
    return this.#submit(state, { schema: 'command-v1', key: `k${String(++this.#key)}`, actor: this.actorId, expiresTick: (start + span + this.#n.ticksPerDay).toString(), plan });
  }

  /** Walk towards `goal` (at most 7 steps), then `op` there if reached. */
  #goAndDo(state: WorldState, path: readonly string[], op: Op | null): WorldState {
    const plan: Stage[] = [];
    for (const cell of path.slice(0, 7)) {
      const [x, y] = cell.split(',') as [string, string];
      plan.push({ after: plan.length === 0 ? '0' : this.#n.ticksPerStep.toString(), ops: [{ kind: 'MOVE', toX: x, toY: y }] });
    }
    if (op !== null && path.length <= 7) plan.push({ after: plan.length === 0 ? '0' : this.#n.ticksPerStep.toString(), ops: [op] });
    if (plan.length === 0) return state;
    return this.#command(state, plan);
  }

  /** Paths from `from` to every reachable cell (one breadth-first search per decision). */
  #paths(state: WorldState, from: string): (to: string) => string[] | null {
    const prev = new Map<string, string | null>([[from, null]]);
    const queue = [from];
    for (let h = 0; h < queue.length; h++) {
      const at = queue[h]!;
      const [x, y] = at.split(',').map(Number) as [number, number];
      for (const [nx, ny] of [[x + 1, y], [x, y + 1], [x - 1, y], [x, y - 1]] as const) {
        const key = `${String(nx)},${String(ny)}`;
        if (prev.has(key) || state.get('cell', key)?.passable !== true) continue;
        prev.set(key, at);
        queue.push(key);
      }
    }
    return (to: string): string[] | null => {
      if (!prev.has(to)) return null;
      const path: string[] = [];
      for (let at: string | null = to; at !== null && at !== from; at = prev.get(at) ?? null) path.unshift(at);
      return path;
    };
  }

  #live(state: WorldState): boolean {
    return state.liveOrderCountOfActor(this.actorId) > 0;
  }

  /** Called before every tick; returns the state with whatever it submitted. */
  act(state: WorldState): WorldState {
    const t = BigInt(state.head().tick);
    const T = t + 1n;
    const day = T / this.#n.ticksPerDay;
    const vital = state.get('vital', this.actorId);
    if (vital === undefined) return state;
    if (T % this.#n.ticksPerDay === 0n) {
      const h = BigInt(vital.hunger);
      if (h > this.maxHunger) this.maxHunger = h;
      if (h > 0n) this.hungryDays += 1;
      if (day % 90n === 0n) this.coinByQuarter.push(this.#hold(state, 'coin').toString());
    }
    // away: a routine works where the body stands, until it comes back
    if (this.#away !== null) {
      if (T < this.#away.until) return state;
      this.#away = null;
      return this.#submit(state, { schema: 'config-v1', key: `k${String(++this.#key)}`, actor: this.actorId, routine: null });
    }
    if (this.#live(state)) return state;
    const view = perceive(state, this.env, this.actorId, T);
    // remember markets: in sight, and from the boards in sight
    for (const m of view.markets) this.#remember(m.settlementId, m.x, m.y, m.prices, m.bidDepth, m.askDepth, T);
    for (const b of view.boards) {
      const k = this.known.get(b.about);
      if (k === undefined || k.seenAt < BigInt(b.seenAt)) this.#remember(b.about, b.x, b.y, b.prices, b.bidDepth, b.askDepth, BigInt(b.seenAt));
    }
    const here = `${view.position.x},${view.position.y}`;
    const pathTo = this.#paths(state, here);
    const awayFor = T % this.#n.ticksPerDay === 1n ? this.#awayAt(day) : null;
    if (awayFor !== null) {
      // leave a routine: work the site it stands on (or say something at a centre), every other tick
      const site = view.sites.find((s) => `${s.x},${s.y}` === here);
      const plan: Stage[] = [{ after: '0', ops: [site === undefined ? { kind: 'SAY', textB64: 'aGk=' } : { kind: 'WORK', site: here }] }];
      const until = T + awayFor * this.#n.ticksPerDay;
      this.#away = { until };
      return this.#submit(state, {
        schema: 'config-v1',
        key: `k${String(++this.#key)}`,
        actor: this.actorId,
        routine: { plan, maxRuns: '1000', untilTick: until.toString(), stopIfHungerAtLeast: '3', everyTicks: '2', stopAfterFailures: '3' },
      });
    }
    const hold = (r: string): bigint => BigInt((view.holdings as Record<string, string>)[r] ?? '0');
    const coin = hold('coin');
    const atMarket = view.markets.find((m) => `${m.x},${m.y}` === here);
    // 1. grain for 20 days
    if (hold('grain') < 20n) {
      if (atMarket !== undefined) {
        const ask = BigInt(atMarket.prices.grain);
        const q = [20n - hold('grain'), this.#n.maxTradeQty, BigInt(atMarket.askDepth.grain), coin / (ask > 0n ? ask : 1n)].reduce((a, b) => (a < b ? a : b));
        if (q >= 1n) return this.#command(state, [{ after: '0', ops: [{ kind: 'BUY', resource: 'grain', qty: q.toString() }] }]);
      }
    }
    // 2. sell what is beyond its needs where a known market buys it
    const keep: Record<Traded, bigint> = { grain: 20n, ore: 0n, tools: 1n, wood: 0n };
    let bestSale: { score: bigint; path: string[]; op: Op } | null = null;
    for (const k of this.known.values()) {
      const path = pathTo(`${k.x},${k.y}`);
      if (path === null) continue;
      for (const r of TRADED) {
        const q = [hold(r) - keep[r], this.#n.maxTradeQty, k.bidDepth[r]].reduce((a, b) => (a < b ? a : b));
        if (q < 1n) continue;
        const score = this.#bid(k.prices[r]) * q - BigInt(path.length);
        if (bestSale === null || score > bestSale.score) bestSale = { score, path, op: { kind: 'SELL', resource: r, qty: q.toString() } };
      }
    }
    if (bestSale !== null && bestSale.score > 0n) return this.#goAndDo(state, bestSale.path, bestSale.op);
    // 3. craft tools when they pay 3 × their materials
    const best = (r: Traded): bigint => [...this.known.values()].reduce((m, k) => (k.bidDepth[r] >= 1n && this.#bid(k.prices[r]) > m ? this.#bid(k.prices[r]) : m), 0n);
    const crafting = best('tools') > 3n * (2n * best('wood') + best('ore'));
    if (crafting && hold('wood') >= 2n && hold('ore') >= 1n && BigInt(view.vital.fatigue) < this.#n.fatigueMax - 1n) {
      const centre = view.centres[0];
      if (centre !== undefined) {
        const path = pathTo(`${centre.x},${centre.y}`);
        if (path !== null) return this.#goAndDo(state, path, { kind: 'CRAFT', recipe: 'tools' });
      }
    }
    // 4. work the best site in sight within its fatigue
    if (BigInt(view.vital.fatigue) >= this.#n.fatigueMax - 1n) return state; // rest
    const value = (kind: string): bigint => {
      if (kind === 'field') return hold('grain') < 30n ? 10n : best('grain');
      if (kind === 'woodlot') return (crafting && hold('wood') < 2n ? 10n : 0n) + best('wood');
      return (crafting && hold('ore') < 1n ? 10n : 0n) + best('ore');
    };
    let bestWork: { score: bigint; path: string[]; key: string } | null = null;
    for (const s of view.sites) {
      if (BigInt(s.avail) < 1n) continue;
      const key = `${s.x},${s.y}`;
      const path = pathTo(key);
      if (path === null || path.length > 7) continue;
      const score = value(s.kind) * 4n - BigInt(path.length);
      if (score > 0n && (bestWork === null || score > bestWork.score)) bestWork = { score, path, key };
    }
    if (bestWork !== null) return this.#goAndDo(state, bestWork.path, { kind: 'WORK', site: bestWork.key });
    // 5. nothing to do here: walk towards the market that buys most
    return state;
  }

  #remember(sid: string, x: string, y: string, prices: Record<string, string>, bid: Record<string, string>, ask: Record<string, string>, seenAt: bigint): void {
    const r = (o: Record<string, string>): Record<Traded, bigint> => ({ grain: BigInt(o['grain']!), ore: BigInt(o['ore']!), tools: BigInt(o['tools']!), wood: BigInt(o['wood']!) });
    this.known.set(sid, { x, y, prices: r(prices), bidDepth: r(bid), askDepth: r(ask), seenAt });
  }

  /** Record its sales from a tick commit. */
  observe(commit: CommitBundle, _before: WorldState, after: WorldState, day: number): void {
    for (const d of commit.deltas) {
      if (d.cause.orderId === null) continue;
      const order = after.get('order', d.cause.orderId);
      if (order === undefined || order.actorId !== this.actorId) continue;
      for (const op of d.ops) {
        if (op.kind !== 'SELL') continue;
        const body = after.get('body', this.actorId)!;
        const coin = d.changes.find((ch) => ch.table === 'balance' && JSON.stringify(ch.key) === JSON.stringify([this.actorId, 'coin']));
        const gained = coin === undefined ? 0n : BigInt((coin.after as { qty: string }).qty) - BigInt((coin.before as { qty: string } | null)?.qty ?? '0');
        const at = after.rows('settlement').find((s) => s.x === body.x && s.y === body.y)?.settlementId ?? '?';
        this.sales.push({ day, resource: op.resource, qty: op.qty, at, coin: gained.toString() });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// the run and the goals of phase2-economy §2
// ---------------------------------------------------------------------------

type DaySample = {
  day: number;
  marketCoin: Record<string, string>;
  marketTools: Record<string, string>;
  bidDepth: Record<string, Record<Traded, string>>;
  prices: Record<string, Record<Traded, string>>;
  npcCoinMedian: string;
  /** internal NPCs' coin: 25th percentile, median, 75th percentile, maximum */
  npcCoin: [string, string, string, string];
  starving: number;
  population: Record<string, string>;
  /** round 4, per settlement: market grain, population hungerDays, deaths so far, grain available on its fields */
  grain: Record<string, string>;
  hungerDays: Record<string, string>;
  deaths: Record<string, string>;
  fieldAvail: Record<string, string>;
  /** the internal NPCs' highest hunger */
  npcHungerMax: number;
  msPerDay: number;
};

function median(values: bigint[]): bigint {
  if (values.length === 0) return 0n;
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor((s.length - 1) / 2)]!;
}

function sample(state: WorldState, env: G2Env, day: number, msPerDay: number, internal: readonly string[]): DaySample {
  const marketCoin: Record<string, string> = {};
  const marketTools: Record<string, string> = {};
  const bidDepth: Record<string, Record<Traded, string>> = {};
  const prices: Record<string, Record<Traded, string>> = {};
  const population: Record<string, string> = {};
  const grain: Record<string, string> = {};
  const hungerDays: Record<string, string> = {};
  const deaths: Record<string, string> = {};
  const fieldAvail: Record<string, string> = {};
  const fields = state.rows('site').filter((site) => site.kind === 'field');
  for (const s of state.rows('settlement')) {
    const id = s.settlementId;
    const qty = (r: string): bigint => BigInt(state.get('balance', [id, r])?.qty ?? '0');
    marketCoin[id] = qty('coin').toString();
    marketTools[id] = qty('tools').toString();
    const market = state.get('market', id)!;
    const n = g2Numbers(env.params);
    const depth = marketDepth(qty, market.prices, n.bidPerMille, n.target);
    bidDepth[id] = depth.bidDepth;
    prices[id] = { ...market.prices };
    const P = state.get('population', id)!;
    population[id] = P.count;
    grain[id] = qty('grain').toString();
    hungerDays[id] = P.hungerDays;
    deaths[id] = P.deaths;
    fieldAvail[id] = fields.filter((f) => f.settlement === id).reduce((a, f) => a + availableStock(n, f, BigInt(day)), 0n).toString();
  }
  const hungerMax = env.params.laws.hungerMax;
  let starving = 0;
  let npcHungerMax = 0;
  const coins: bigint[] = [];
  for (const a of internal) {
    coins.push(BigInt(state.get('balance', [a, 'coin'])?.qty ?? '0'));
    const h = state.get('vital', a)?.hunger;
    if (h === hungerMax) starving += 1;
    if (h !== undefined && Number(h) > npcHungerMax) npcHungerMax = Number(h);
  }
  const sorted = [...coins].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const at = (q: number): string => (sorted[Math.floor((sorted.length - 1) * q)] ?? 0n).toString();
  return { day, marketCoin, marketTools, bidDepth, prices, npcCoinMedian: median(coins).toString(), npcCoin: [at(0.25), at(0.5), at(0.75), at(1)], starving, population, grain, hungerDays, deaths, fieldAvail, npcHungerMax, msPerDay };
}

type SeedResult = {
  seed: string;
  years: number;
  seconds: number;
  msPerDay: number;
  /** round 3: market coin ≥ (Σ genesis coin) div count(settlements) div 10 */
  E1: Record<string, number>;
  /** the old absolute E1: market coin ≥ 30 */
  E1abs: Record<string, number>;
  E1threshold: string;
  E2: number;
  /** E2 relative to the start coin: NPC median ≥ start.coin div 2 */
  E2rel: number;
  E3: Record<string, number>;
  E4: Record<string, number>;
  E5: unknown;
  E6: { populationMin: number; populationEnd: Record<string, string>; ledgerBalanced: boolean; starvingStart: number; starvingEnd: number; starvingMax: number };
  coin: { markets: string; npcs: string; externals: string; muse: string };
  ledger: Record<string, unknown>;
  pass: Record<string, boolean>;
  series?: DaySample[];
  diag?: unknown;
  markets?: unknown;
  rawRows?: string[];
  npcs?: unknown;
  /** the internal NPCs' coin quartiles at the end of each quarter */
  npcCoinByQuarter: string[];
  asks: Record<string, { median: number; atFloor: number }>;
  food: unknown;
  marketCoinByQuarter: string[];
};

function ledgerBalanced(state: WorldState): boolean {
  return state.rows('ledger').every((l) => {
    let sum = 0n;
    for (const b of state.rows('balance')) if (b.resource === l.resource) sum += BigInt(b.qty);
    const sinks = Object.values(l.sinks as unknown as Record<string, string>).reduce((a, v) => a + BigInt(v), 0n);
    const sources = Object.values(l.sources as unknown as Record<string, string>).reduce((a, v) => a + BigInt(v), 0n);
    return sum === BigInt(l.genesis) + sources - sinks;
  });
}

function runSeed(variant: Variant, seedText: string, years: number, withMuse: boolean, keepSeries: boolean, withDiag = false): SeedResult {
  const seed = /^[0-9a-f]{64}$/.test(seedText) ? seedText : BigInt(seedText).toString(16).padStart(64, '0');
  const env = makeWorldEnv(seed, variant.params, defaultRegistry()) as G2Env;
  let state = genesis(env).state;
  const genesisCoin = state.rows('balance').filter((b) => b.resource === 'coin').reduce((a, b) => a + BigInt(b.qty), 0n);
  const internal = state.rows('npc').filter((n) => n.controller === 'internal').map((n) => n.actorId);
  let muse: ScriptedMuse | null = null;
  if (withMuse) {
    const r = incarnate(state, env, PRINCIPAL, 's/0');
    if (r.code !== 'INCARNATED') throw new Error(`incarnate: ${r.code}`);
    state = r.state;
    muse = new ScriptedMuse(env, r.actorId);
  }
  const ticksPerDay = BigInt(env.params.calendar.ticksPerDay);
  const days = years * Number(env.params.calendar.daysPerYear);
  const series: DaySample[] = [];
  const diag = withDiag ? new TradeDiag(env) : null;
  const t0 = Date.now();
  let dayStart = Date.now();
  for (let i = 0n; i < BigInt(days) * ticksPerDay; i += 1n) {
    if (muse !== null) state = muse.act(state);
    const before = state;
    const result = tick(state, env);
    state = result.state;
    const T = BigInt(state.head().tick);
    if (muse !== null) muse.observe(result.commit, before, state, Number(T / ticksPerDay));
    diag?.onTick(before, state, result.commit);
    if (T % ticksPerDay === 0n) {
      const now = Date.now();
      series.push(sample(state, env, Number(T / ticksPerDay), now - dayStart, internal));
      dayStart = now;
    }
  }
  const seconds = (Date.now() - t0) / 1000;
  const ids = state.rows('settlement').map((s) => s.settlementId);
  const frac = (f: (d: DaySample) => boolean): number => series.filter(f).length / series.length;
  const E1: Record<string, number> = {};
  const E1abs: Record<string, number> = {};
  const E3: Record<string, number> = {};
  const E1threshold = genesisCoin / BigInt(ids.length) / 10n;
  for (const id of ids) {
    E1[id] = frac((d) => BigInt(d.marketCoin[id]!) >= E1threshold);
    E1abs[id] = frac((d) => BigInt(d.marketCoin[id]!) >= 30n);
    E3[id] = frac((d) => BigInt(d.marketTools[id]!) >= 1n);
  }
  const E2 = frac((d) => BigInt(d.npcCoinMedian) >= 5n);
  const E2rel = frac((d) => BigInt(d.npcCoinMedian) >= BigInt(variant.params.start.coin) / 2n);
  const E4: Record<string, number> = {};
  for (const r of TRADED) E4[r] = frac((d) => ids.some((id) => BigInt(d.bidDepth[id]![r]) >= 1n));
  const sum = (who: readonly string[]): string => who.reduce((a, id) => a + BigInt(state.get('balance', [id, 'coin'])?.qty ?? '0'), 0n).toString();
  const externals = state.rows('npc').filter((n) => n.controller === 'external' && n.actorId !== muse?.actorId).map((n) => n.actorId);
  const popTotals = series.map((d) => Object.values(d.population).reduce((a, v) => a + Number(v), 0));
  let E5: unknown = null;
  let e5pass = true;
  if (muse !== null) {
    const half = days / 2;
    const earnedLate = muse.sales.filter((s) => s.day > half).reduce((a, s) => a + Number(s.coin), 0);
    const bySite: Record<string, number> = {};
    for (const s of muse.sales) bySite[`${s.resource}@${s.at}`] = (bySite[`${s.resource}@${s.at}`] ?? 0) + Number(s.qty);
    E5 = { coinByQuarter: muse.coinByQuarter, coinEnd: state.get('balance', [muse.actorId, 'coin'])?.qty, maxHunger: muse.maxHunger.toString(), hungryDays: muse.hungryDays, earnedSecondHalf: earnedLate, sold: bySite, refusals: muse.log.slice(0, 5) };
    e5pass = muse.maxHunger === 0n && earnedLate > 0;
  }
  const E6 = {
    populationMin: Math.min(...popTotals),
    populationEnd: series.at(-1)!.population,
    ledgerBalanced: ledgerBalanced(state),
    starvingStart: series[0]!.starving,
    starvingEnd: series.at(-1)!.starving,
    starvingMax: Math.max(...series.map((d) => d.starving)),
  };
  const ledger: Record<string, unknown> = {};
  for (const l of state.rows('ledger')) ledger[l.resource] = { sources: l.sources, sinks: l.sinks };
  return {
    seed: seedText,
    years,
    seconds,
    msPerDay: (seconds * 1000) / days,
    E1,
    E1abs,
    E1threshold: E1threshold.toString(),
    E2,
    E2rel,
    E3,
    E4,
    E5,
    E6,
    coin: { markets: sum(ids), npcs: sum(internal), externals: sum(externals), muse: muse === null ? '-' : (state.get('balance', [muse.actorId, 'coin'])?.qty ?? '0') },
    ledger,
    pass: {
      E1: Object.values(E1).every((v) => v >= 0.8),
      E2: E2 >= 0.8,
      E1abs: Object.values(E1abs).every((v) => v >= 0.8),
      E2rel: E2rel >= 0.8,
      E3: Object.values(E3).every((v) => v >= 0.5),
      E4: Object.values(E4).every((v) => v >= 0.9),
      E5: e5pass,
      E6: E6.populationMin > 0 && E6.ledgerBalanced && E6.starvingEnd <= E6.starvingStart,
    },
    ...(keepSeries ? { series } : {}),
    ...(diag === null ? {} : { diag: diag.summary(), npcs: diag.npcSummary(state), markets: diag.marketFlows, rawRows: diag.rows }),
    npcCoinByQuarter: series.filter((d) => d.day % 90 === 0).map((d) => d.npcCoin.join('/')),
    // asks over all markets and days: the median, and the share of market-days at priceMin
    asks: Object.fromEntries(
      TRADED.map((r) => {
        const all = series.flatMap((d) => Object.values(d.prices).map((p) => Number(p[r]))).sort((a, b) => a - b);
        const floor = Number(variant.params.market.priceMin);
        return [r, { median: all[Math.floor(all.length / 2)] ?? 0, atFloor: all.length === 0 ? 0 : Math.round((all.filter((v) => v <= floor).length / all.length) * 100) / 100 }];
      }),
    ),
    // round 4: the population's hunger and the grain
    food: (() => {
      const ids2 = Object.keys(series[0]?.population ?? {});
      const n2 = g2Numbers(variant.params);
      let hungry = 0;
      let bare = 0;
      let noTools = 0;
      for (const d of series) {
        for (const id of ids2) {
          if (d.hungerDays[id] === '0') continue;
          hungry += 1;
          const need = (BigInt(d.population[id]!) * n2.grainPerMille + 999n) / 1000n;
          if (BigInt(d.fieldAvail[id]!) < need) bare += 1;
          if (d.marketTools[id] === '0') noTools += 1;
        }
      }
      const last = series[series.length - 1];
      const grainMedian = Object.fromEntries(ids2.map((id) => {
        const v = series.map((d) => Number(d.grain[id])).sort((a, b) => a - b);
        return [id, v[Math.floor(v.length / 2)] ?? 0];
      }));
      return {
        hungrySettlementDays: hungry,
        hungryWithBareFields: bare,
        hungryWithNoMarketTools: noTools,
        maxHungerDays: Math.max(0, ...series.flatMap((d) => Object.values(d.hungerDays).map(Number))),
        deaths: last === undefined ? {} : last.deaths,
        populationMin: Object.fromEntries(ids2.map((id) => [id, Math.min(...series.map((d) => Number(d.population[id])))])),
        marketGrainMedian: grainMedian,
        npcHungerMax: Math.max(0, ...series.map((d) => d.npcHungerMax)),
      };
    })(),
    // the market coin at the end of each quarter, per market
    marketCoinByQuarter: series.filter((d) => d.day % 90 === 0).map((d) => Object.values(d.marketCoin).join('/')),
  };
}

function main(argv: readonly string[]): number {
  const arg = (name: string, fallback: string): string => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : fallback;
  };
  const sets: string[] = [];
  argv.forEach((a, i) => {
    if (a === '--set' && argv[i + 1] !== undefined) sets.push(argv[i + 1]!);
  });
  const variant = variantOf(arg('variant', 'base'), sets);
  const seeds = arg('seeds', '1,2,3').split(',');
  const years = Number(arg('years', '1'));
  const withMuse = argv.includes('--muse');
  const out = arg('out', 'tmp/economy');
  mkdirSync(out, { recursive: true });
  const results: SeedResult[] = [];
  for (const seed of seeds) {
    const r = runSeed(variant, seed, years, withMuse, argv.includes('--series'), argv.includes('--diag'));
    if (r.rawRows !== undefined) {
      writeFileSync(join(out, `${variant.name}-s${seed}.jsonl`), r.rawRows.join('\n'));
      delete r.rawRows;
    }
    results.push(r);
    const pct = (v: number): string => `${String(Math.round(v * 100))}%`;
    process.stdout.write(
      `${variant.name} seed ${seed}: ${r.seconds.toFixed(1)} s (${r.msPerDay.toFixed(1)} ms/day) ` +
        `E1 ${Object.values(r.E1).map(pct).join('/')} E2 ${pct(r.E2)} E3 ${Object.values(r.E3).map(pct).join('/')} ` +
        `E4 ${TRADED.map((t) => `${t}:${pct(r.E4[t]!)}`).join(' ')} E5 ${JSON.stringify(r.E5)} ` +
        `E6 ${JSON.stringify({ min: r.E6.populationMin, end: r.E6.populationEnd, ledger: r.E6.ledgerBalanced, starving: [r.E6.starvingStart, r.E6.starvingEnd, r.E6.starvingMax] })} ` +
        `coin ${JSON.stringify(r.coin)} pass ${JSON.stringify(r.pass)}\n`,
    );
  }
  writeFileSync(join(out, `${variant.name}.json`), JSON.stringify({ variant: variant.name, params: variant.params, results }, null, 1));
  return 0;
}

process.exitCode = main(process.argv.slice(2));
