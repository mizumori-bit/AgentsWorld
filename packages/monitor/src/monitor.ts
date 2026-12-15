// World Vitality Monitor for g2 worlds (docs/design/phase1-observation.md §1–§3).
//
// Read-only and pure: it reads a WorldState at each day boundary (and, on the recorded
// path, the commits of that day) through core's public API, and returns the day's
// metrics and the chronicle events it found. It never writes to a world, never steers
// a value, and never decides pass or fail: thresholds are monitor settings, not
// Parameters, and the invariants it reports are observations for the caller to judge.
//
// What a day boundary can and cannot show (the simulate path keeps no commits):
//  - orders are never removed from the `order` table, so every order made during the
//    day (mind orders "m/<T>/<actor>", principal orders "o/<acceptSeq>") and every order
//    that ended during the day is visible exactly;
//  - a think that chose to rest leaves no order: thinks and rests are counted only when
//    the day's commits are given (each think rewrites the NPC's `mind` row once);
//  - trade intents are seen at day boundaries; an intent set and ended within one day is
//    seen only through the orders it produced.
import { divNonNeg } from '@mw/canon';
import { bidOf } from '@mw/core';
import type { CommitRecord, G2Params, Key, LawRow, OrderRow, Stage, TableName, TradeIntent, WorldState } from '@mw/core';
import { distribution, int } from './stats.ts';
import type { Distribution } from './stats.ts';

const TRADED = ['grain', 'ore', 'tools', 'wood'] as const;
const RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood'] as const;
type Traded = (typeof TRADED)[number];
type Amounts = { readonly [R in Traded]: string };

/** Thresholds of the chronicle (phase1-observation §3). Monitor settings, never Parameters. */
export type MonitorConfig = {
  /** A famine starts when a settlement's hungerDays reaches this (default: the world's `population.starveDays`). */
  readonly famineDays?: bigint;
  /** A price shock: today's price at least `priceShockFactor` times, or at most 1/`priceShockFactor` of, the price `priceShockWindowDays` ago. */
  readonly priceShockFactor?: bigint;
  readonly priceShockWindowDays?: number;
  /** Market distress: the market's coin below its cheapest bid for this many days in a row. */
  readonly distressDays?: number;
};

/** Where an observation comes from: the tick, the commit (recorded path only) and the rows (profile NAR-03). */
export type Evidence = {
  readonly tick: string;
  readonly commitNo: string | null;
  readonly rows: readonly { readonly table: TableName; readonly key: Key }[];
};

export type ChronicleKind =
  | 'famine-start'
  | 'famine-end'
  | 'migration'
  | 'price-shock'
  | 'market-distress'
  | 'settlement-extinct'
  | 'settlement-revived'
  | 'trade-route-opened';

export type ChronicleEvent = {
  readonly kind: ChronicleKind;
  readonly day: string;
  readonly settlement: string | null;
  /** Kind-specific facts, all decimal strings or ids. */
  readonly details: { readonly [field: string]: string | readonly string[] };
  readonly evidence: Evidence;
};

export type SettlementMetrics = {
  readonly settlementId: string;
  readonly population: string;
  readonly hungerDays: string;
  readonly births: string;
  readonly deaths: string;
  readonly migratedIn: string;
  readonly migratedOut: string;
  readonly market: { readonly coin: string; readonly stock: Amounts; readonly prices: Amounts; readonly bids: Amounts };
  /** Rows of the settlement's rumour board (`board` rows it hosts). */
  readonly boards: string;
};

/** The candidate kind an order carries out, read from its plan (phase1-rules-m2 §6.5, m3 §7.4). */
/** What an order is for, by its last op (`say`: an order ending in SAY, phase2-rules-m1 §6). */
export type OrderKind = 'harvest' | 'chop' | 'mine' | 'craft' | 'sell' | 'buygrain' | 'buytools' | 'trade' | 'travel' | 'say' | 'other';
const ORDER_KINDS: readonly OrderKind[] = ['harvest', 'chop', 'mine', 'craft', 'sell', 'buygrain', 'buytools', 'trade', 'travel', 'say', 'other'];

export type Outcomes = {
  readonly completed: string;
  readonly expired: string;
  readonly cancelled: string;
  /** Failed orders by reason (NOT_AVAILABLE, INSUFFICIENT, DEPLETED, MARKET_EMPTY, …). */
  readonly failed: { readonly [reason: string]: string };
};

/** Ledger flows by name, as the ledger row has them (sources: craft, harvest, transform; sinks: build, craft, eat, experiment, transform, wear), keys in byte order. */
export type Flows = { readonly [name: string]: string };

export type ResourceMetrics = {
  /** Sum of every actor's balance. */
  readonly total: string;
  readonly genesis: string;
  readonly sources: Flows;
  readonly sinks: Flows;
  /** Today's increase of each source and sink. */
  readonly today: { readonly sources: Flows; readonly sinks: Flows };
};

/** A sale at one settlement of what the NPC last bought at another. */
export type Delivery = { readonly actor: string; readonly resource: string; readonly from: string; readonly to: string; readonly qty: string; readonly tick: string };

/** Every flow of a ledger row's `sources` or `sinks`, keys sorted, absent keys as "0". */
function flowsOf(now: Flows | undefined, then: Flows | undefined): { readonly total: Flows; readonly today: Flows; readonly sum: bigint } {
  const names = [...new Set([...Object.keys(now ?? {}), ...Object.keys(then ?? {})])].sort();
  const total: Record<string, string> = {};
  const today: Record<string, string> = {};
  let sum = 0n;
  for (const name of names) {
    const v = int(now?.[name]);
    total[name] = v.toString();
    today[name] = (v - int(then?.[name])).toString();
    sum += v;
  }
  return { total, today, sum };
}

/**
 * Research in the world (phase3-rules-m3), as the operator sees it: how many laws there are, the findings, the
 * proposals by status (and the reasons of the rejected ones), the definitions, who knows them and how, and the teach
 * terms of contracts by state. Never shown to a principal.
 */
export type ResearchMetrics = {
  /** The law rows of the world (fixed at Genesis). */
  readonly laws: string;
  /** Finding rows, and the bodies that have any. */
  readonly findings: string;
  readonly findingBodies: string;
  readonly inventions: { readonly reviewing: string; readonly accepted: string; readonly rejected: string; readonly abandoned: string };
  /** The reasons of the rejected proposals, by code (a proposal may have several), keys in byte order. */
  readonly reasons: { readonly [code: string]: string };
  readonly definitions: string;
  /** Know rows by how the body came to know: invented or taught. */
  readonly knows: { readonly invented: string; readonly taught: string };
  /** The teach terms of every contract, by their state (open, taught, void), keys in byte order. */
  readonly teach: { readonly [state: string]: string };
  /** Proposals submitted today and definitions made today. */
  readonly today: { readonly submitted: string; readonly definitions: string };
};

/** The laws of a world and the quality of each of its sites (phase3-rules-m3 §4): the operator's eyes only, never a principal's. */
export type WorldLaws = { readonly laws: readonly LawRow[]; readonly grades: { readonly [site: string]: string } };

/** The laws and grades of `state` (both fixed at Genesis), laws keyed [method, place] in that order, grades by "x,y". */
export function worldLawsOf(state: WorldState): WorldLaws {
  const laws = state.hasTable('law') ? state.rows('law') : [];
  const grades: { [site: string]: string } = {};
  for (const site of state.rows('site')) grades[`${site.x},${site.y}`] = site.grade;
  return { laws, grades };
}

function sortedCounts(m: Map<string, bigint>): { readonly [key: string]: string } {
  return Object.fromEntries([...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => [k, v.toString()]));
}

/** The research metrics of `state`; `prevTick` < today's ticks <= `tick`. */
function researchMetricsOf(state: WorldState, prevTick: bigint, tick: bigint): ResearchMetrics {
  const today = (t: string): boolean => int(t) > prevTick && int(t) <= tick;
  if (!state.hasTable('finding')) {
    return { laws: '0', findings: '0', findingBodies: '0', inventions: { reviewing: '0', accepted: '0', rejected: '0', abandoned: '0' }, reasons: {}, definitions: '0', knows: { invented: '0', taught: '0' }, teach: {}, today: { submitted: '0', definitions: '0' } };
  }
  const findings = state.rows('finding');
  const status = { reviewing: 0n, accepted: 0n, rejected: 0n, abandoned: 0n };
  const reasons = new Map<string, bigint>();
  let submitted = 0n;
  for (const inv of state.rows('invention')) {
    status[inv.status] += 1n;
    if (today(inv.openedTick)) submitted += 1n;
    for (const r of inv.reasons) reasons.set(r.code, (reasons.get(r.code) ?? 0n) + 1n);
  }
  const defs = state.rows('def');
  const knows = { invented: 0n, taught: 0n };
  for (const k of state.rows('know')) knows[k.via] += 1n;
  const teach = new Map<string, bigint>();
  for (const c of state.rows('contract')) {
    c.terms.forEach((t, i) => {
      if (t.kind !== 'teach') return;
      const st = c.termState[i] ?? 'open';
      teach.set(st, (teach.get(st) ?? 0n) + 1n);
    });
  }
  return {
    laws: String(state.size('law')),
    findings: String(findings.length),
    findingBodies: String(new Set(findings.map((f) => f.actorId)).size),
    inventions: { reviewing: status.reviewing.toString(), accepted: status.accepted.toString(), rejected: status.rejected.toString(), abandoned: status.abandoned.toString() },
    reasons: sortedCounts(reasons),
    definitions: String(defs.length),
    knows: { invented: knows.invented.toString(), taught: knows.taught.toString() },
    teach: sortedCounts(teach),
    today: { submitted: submitted.toString(), definitions: String(defs.filter((d) => today(d.createdTick)).length) },
  };
}

export type DayReport = {
  readonly day: string;
  readonly tick: string;
  readonly year: string;
  readonly season: string;
  readonly settlements: readonly SettlementMetrics[];
  readonly npcs: {
    readonly count: string;
    readonly coin: Distribution;
    /** coin + holdings valued at the ask prices of the NPC's home market. */
    readonly value: Distribution;
    readonly hunger: Distribution;
    /** Markets the NPC holds a belief about (internal NPCs). */
    readonly knownMarkets: Distribution;
  };
  readonly activity: {
    /** Thinks and rests: null when the day's commits were not given (simulate path). */
    readonly thinks: string | null;
    readonly rests: string | null;
    readonly mindOrders: { readonly created: string; readonly byKind: { readonly [K in OrderKind]: string } };
    readonly mindOutcomes: Outcomes;
    readonly principalOrders: { readonly created: string; readonly outcomes: Outcomes };
    readonly intents: {
      /** Trade intents set today (trade orders made). */
      readonly set: string;
      /** Deliveries today: completed sales of a resource at another settlement than where the NPC last bought it. */
      readonly delivered: string;
      /** Intents seen to end without a delivery (expired or abandoned). */
      readonly endedUndelivered: string;
      /** Intents held at the end of the day. */
      readonly active: string;
    };
    /** Today's deliveries, one per sale (`qty` is the quantity the SELL asked for). */
    readonly deliveries: readonly Delivery[];
  };
  readonly resources: { readonly [R in (typeof RESOURCES)[number]]: ResourceMetrics };
  /** Laws, findings, inventions, definitions, knowledge and teaching (phase3-rules-m3); the operator's view. */
  readonly research: ResearchMetrics;
  /** Rows per table of the world's table set. */
  readonly rows: { readonly [table: string]: string };
  /** Conservation of resources and people, non-negative holdings, prices in range: true when they hold. */
  readonly invariants: { readonly resources: boolean; readonly population: boolean; readonly nonNegative: boolean; readonly prices: boolean; readonly problems: readonly string[] };
  /** Chronicle events found today. */
  readonly events: readonly ChronicleEvent[];
};

/** A day's commits on the recorded path: only the records are read. */
export type DayCommits = readonly { readonly record: CommitRecord }[];

function zeroOutcomes(): { completed: bigint; expired: bigint; cancelled: bigint; failed: Map<string, bigint> } {
  return { completed: 0n, expired: 0n, cancelled: 0n, failed: new Map() };
}

function outcomesOf(o: ReturnType<typeof zeroOutcomes>): Outcomes {
  return {
    completed: o.completed.toString(),
    expired: o.expired.toString(),
    cancelled: o.cancelled.toString(),
    failed: Object.fromEntries([...o.failed.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => [k, v.toString()])),
  };
}

function count(o: ReturnType<typeof zeroOutcomes>, order: OrderRow): void {
  if (order.status === 'completed') o.completed += 1n;
  else if (order.status === 'expired') o.expired += 1n;
  else if (order.status === 'cancelled') o.cancelled += 1n;
  else if (order.status === 'failed') o.failed.set(order.reason ?? 'null', (o.failed.get(order.reason ?? 'null') ?? 0n) + 1n);
}

function isTerminal(order: OrderRow): boolean {
  return order.status !== 'pending' && order.status !== 'waiting';
}

function lastOp(plan: readonly Stage[] | undefined): Stage['ops'][number] | undefined {
  const stage = plan?.[plan.length - 1];
  return stage?.ops[stage.ops.length - 1];
}

/** The cell an order's plan ends at: its last MOVE, or null when it has none. */
function finalCell(plan: readonly Stage[] | undefined): string | null {
  let cell: string | null = null;
  for (const stage of plan ?? []) for (const op of stage.ops) if (op.kind === 'MOVE') cell = `${op.toX},${op.toY}`;
  return cell;
}

/** The tick a mind order was made at, read from its key "m/<T>/<actor>". */
function madeAt(orderId: string): bigint {
  return int(orderId.split('/')[1]);
}

function sameIntent(a: TradeIntent | null, b: TradeIntent | null): boolean {
  if (a === null || b === null) return a === b;
  return a.resource === b.resource && a.from === b.from && a.to === b.to && a.untilTick === b.untilTick;
}

type MarketHistory = { prices: Map<string, bigint[]>; shock: Map<string, boolean> };

/**
 * Observes one g2 world day by day. Create it with the world's Parameters and the state it
 * starts from; call `observeDay` with the state at the end of each following day (tick
 * `day × ticksPerDay`), in order. The monitor keeps the little history its chronicle
 * needs (30 days of prices, streaks, the trade routes seen) and nothing else.
 */
export class WorldMonitor {
  readonly #params: G2Params;
  readonly #ticksPerDay: bigint;
  readonly #daysPerYear: bigint;
  readonly #daysPerSeason: bigint;
  readonly #famineDays: bigint;
  readonly #shockFactor: bigint;
  readonly #shockWindow: number;
  readonly #distressDays: number;
  #prev: WorldState;
  /** Orders seen alive at the previous boundary: their outcome is counted on the day they end. */
  #live = new Set<string>();
  #intents = new Map<string, TradeIntent>();
  #famine = new Map<string, boolean>();
  #history: MarketHistory = { prices: new Map(), shock: new Map() };
  #distress = new Map<string, number>();
  #routes = new Set<string>();
  /** Each NPC's cell at the previous boundary, and what it last bought where (until it sells that resource). */
  readonly #cellAt = new Map<string, string>();
  readonly #lastBuy = new Map<string, { readonly resource: string; readonly at: string }>();
  readonly #chronicle: ChronicleEvent[] = [];

  constructor(params: G2Params, start: WorldState, config: MonitorConfig = {}) {
    this.#params = params;
    this.#ticksPerDay = BigInt(params.calendar.ticksPerDay);
    this.#daysPerYear = BigInt(params.calendar.daysPerYear);
    this.#daysPerSeason = BigInt(params.calendar.daysPerSeason);
    this.#famineDays = config.famineDays ?? BigInt(params.population.starveDays);
    this.#shockFactor = config.priceShockFactor ?? 3n;
    this.#shockWindow = config.priceShockWindowDays ?? 30;
    this.#distressDays = config.distressDays ?? 30;
    this.#prev = start;
    for (const m of start.rows('mind')) if (m.intent !== null) this.#intents.set(m.actorId, m.intent);
    for (const p of start.rows('population')) this.#famine.set(p.settlementId, int(p.hungerDays) >= this.#famineDays);
    for (const o of start.rows('order')) if (!isTerminal(o)) this.#live.add(o.orderId);
    for (const b of start.rows('body')) this.#cellAt.set(b.actorId, `${b.x},${b.y}`);
    this.#recordPrices(start);
  }

  /** Every chronicle event so far, in the order found. */
  get chronicle(): readonly ChronicleEvent[] {
    return this.#chronicle;
  }

  #recordPrices(state: WorldState): void {
    for (const m of state.rows('market')) {
      for (const r of TRADED) {
        const key = `${m.settlementId}|${r}`;
        const list = this.#history.prices.get(key) ?? [];
        list.push(int(m.prices[r]));
        if (list.length > this.#shockWindow) list.shift();
        this.#history.prices.set(key, list);
      }
    }
  }

  /**
   * The metrics of the day that ends at `state` (and the chronicle events found in it).
   * `commits` — the commits of the day on the recorded path — make thinks and rests
   * countable and give the events a commit number; without them both are null.
   */
  observeDay(state: WorldState, commits?: DayCommits): DayReport {
    const params = this.#params;
    const prev = this.#prev;
    const tick = int(state.get('clock', 'clock')?.tick);
    const prevTick = int(prev.get('clock', 'clock')?.tick);
    const day = divNonNeg(tick, this.#ticksPerDay);
    const commitAt = new Map<string, string>();
    for (const c of commits ?? []) commitAt.set(c.record.tickAfter, c.record.commitNo);
    const evidence = (atTick: bigint, rows: Evidence['rows']): Evidence => ({ tick: atTick.toString(), commitNo: commitAt.get(atTick.toString()) ?? null, rows });
    const events: ChronicleEvent[] = [];
    const emit = (kind: ChronicleKind, settlement: string | null, details: ChronicleEvent['details'], ev: Evidence): void => {
      events.push({ kind, day: day.toString(), settlement, details, evidence: ev });
    };

    // --- settlements ---
    const bidPerMille = BigInt(params.market.bidPerMille);
    const settlements: SettlementMetrics[] = [];
    const boards = new Map<string, bigint>();
    for (const b of state.rows('board')) boards.set(b.host, (boards.get(b.host) ?? 0n) + 1n);
    const prevPop = new Map(prev.rows('population').map((p) => [p.settlementId, p]));
    let movedOut = 0n;
    const outs: string[] = [];
    const ins: string[] = [];
    for (const s of state.rows('settlement')) {
      const id = s.settlementId;
      const pop = state.get('population', id);
      const market = state.get('market', id);
      const qty = (r: string): bigint => int(state.get('balance', [id, r])?.qty);
      const prices = Object.fromEntries(TRADED.map((r) => [r, int(market?.prices[r]).toString()])) as Amounts;
      const bids = Object.fromEntries(TRADED.map((r) => [r, bidOf(int(market?.prices[r]), bidPerMille).toString()])) as Amounts;
      const coin = qty('coin');
      settlements.push({
        settlementId: id,
        population: pop?.count ?? '0',
        hungerDays: pop?.hungerDays ?? '0',
        births: pop?.births ?? '0',
        deaths: pop?.deaths ?? '0',
        migratedIn: pop?.migratedIn ?? '0',
        migratedOut: pop?.migratedOut ?? '0',
        market: { coin: coin.toString(), stock: Object.fromEntries(TRADED.map((r) => [r, qty(r).toString()])) as Amounts, prices, bids },
        boards: (boards.get(id) ?? 0n).toString(),
      });

      // chronicle: famine, extinction / revival, migration, price shocks, market distress
      const before = prevPop.get(id);
      const count = int(pop?.count);
      const countBefore = int(before?.count);
      const hunger = int(pop?.hungerDays);
      const popRow = [{ table: 'population' as const, key: id }];
      const inFamine = this.#famine.get(id) ?? false;
      if (!inFamine && hunger >= this.#famineDays) {
        this.#famine.set(id, true);
        emit('famine-start', id, { hungerDays: hunger.toString(), population: count.toString() }, evidence(tick, popRow));
      } else if (inFamine && hunger === 0n) {
        this.#famine.set(id, false);
        emit('famine-end', id, { population: count.toString() }, evidence(tick, popRow));
      }
      if (countBefore >= 1n && count === 0n) emit('settlement-extinct', id, { deaths: pop?.deaths ?? '0', migratedOut: pop?.migratedOut ?? '0' }, evidence(tick, popRow));
      if (countBefore === 0n && count >= 1n) emit('settlement-revived', id, { population: count.toString() }, evidence(tick, popRow));
      const out = int(pop?.migratedOut) - int(before?.migratedOut);
      const inn = int(pop?.migratedIn) - int(before?.migratedIn);
      if (out > 0n) {
        movedOut += out;
        outs.push(`${id}:${out.toString()}`);
      }
      if (inn > 0n) ins.push(`${id}:${inn.toString()}`);
      for (const r of TRADED) {
        const key = `${id}|${r}`;
        const list = this.#history.prices.get(key) ?? [];
        // the list holds the prices of the last shockWindow days before today: its first entry is today − shockWindow
        const old = list.length >= this.#shockWindow ? list[list.length - this.#shockWindow] : undefined;
        const p = int(prices[r]);
        const shocked = old !== undefined && old > 0n && (p >= this.#shockFactor * old || this.#shockFactor * p <= old);
        if (shocked && this.#history.shock.get(key) !== true) {
          emit('price-shock', id, { resource: r, price: p.toString(), priceBefore: old.toString(), windowDays: String(this.#shockWindow) }, evidence(tick, [{ table: 'market', key: id }]));
        }
        this.#history.shock.set(key, shocked);
      }
      const cheapestBid = TRADED.map((r) => int(bids[r])).reduce((m, b) => (b < m ? b : m));
      const streak = coin < cheapestBid ? (this.#distress.get(id) ?? 0) + 1 : 0;
      this.#distress.set(id, streak);
      if (streak === this.#distressDays) {
        emit('market-distress', id, { coin: coin.toString(), cheapestBid: cheapestBid.toString(), days: String(streak) }, evidence(tick, [{ table: 'balance', key: [id, 'coin'] }, { table: 'market', key: id }]));
      }
    }
    if (movedOut > 0n) {
      emit('migration', null, { people: movedOut.toString(), from: outs, to: ins }, evidence(tick, settlements.map((s) => ({ table: 'population' as const, key: s.settlementId }))));
    }
    this.#recordPrices(state);

    // --- NPCs ---
    const npcs = state.rows('npc');
    const knownMarkets = new Map<string, bigint>();
    for (const b of state.rows('belief')) knownMarkets.set(b.actorId, (knownMarkets.get(b.actorId) ?? 0n) + 1n);
    const coins: bigint[] = [];
    const values: bigint[] = [];
    const hungers: bigint[] = [];
    const known: bigint[] = [];
    for (const n of npcs) {
      const bal = (r: string): bigint => int(state.get('balance', [n.actorId, r])?.qty);
      const home = state.get('market', n.home);
      const coin = bal('coin');
      coins.push(coin);
      values.push(TRADED.reduce((v, r) => v + bal(r) * int(home?.prices[r]), coin));
      hungers.push(int(state.get('vital', n.actorId)?.hunger));
      if (n.controller === 'internal') known.push(knownMarkets.get(n.actorId) ?? 0n);
    }

    // --- activity: orders made and ended today ---
    const settlementAtCell = new Map(state.rows('settlement').map((s) => [`${s.x},${s.y}`, s.settlementId]));
    const minds = state.rows('mind');
    const intentsNow = new Map<string, TradeIntent>();
    for (const m of minds) if (m.intent !== null) intentsNow.set(m.actorId, m.intent);
    const byKind = new Map<OrderKind, bigint>(ORDER_KINDS.map((k) => [k, 0n]));
    const mindOutcomes = zeroOutcomes();
    const principalOutcomes = zeroOutcomes();
    let mindCreated = 0n;
    let intentsSet = 0n;
    let delivered = 0n;
    const deliveredBy = new Set<string>();
    const consider: OrderRow[] = [];
    const seen = new Set<string>();
    const kindOf = (order: OrderRow, thinkTick: bigint): OrderKind => {
      const op = lastOp(order.plan);
      if (op === undefined) return 'other';
      switch (op.kind) {
        case 'WORK': {
          const site = state.get('site', op.site);
          return site?.kind === 'field' ? 'harvest' : site?.kind === 'woodlot' ? 'chop' : site?.kind === 'mine' ? 'mine' : 'other';
        }
        case 'CRAFT':
          return 'craft';
        case 'SELL':
          return 'sell';
        case 'BUY': {
          if (op.resource !== 'grain' && op.resource !== 'tools') return 'trade';
          // a BUY of grain or tools is a trade when the NPC was left with an intent for it at that think
          const intent = intentsNow.get(order.actorId);
          const fresh = intent !== undefined && intent.resource === op.resource && int(intent.untilTick) > thinkTick + this.#ticksPerDay;
          return fresh ? 'trade' : op.resource === 'grain' ? 'buygrain' : 'buytools';
        }
        case 'MOVE':
          return 'travel';
        case 'SAY':
          return 'say';
        // NPC minds never research (phase3-rules-m3, scope): a mind order never ends with ASSAY, EXPERIMENT or APPLY
        case 'TRANSFER':
        case 'ASSAY':
        case 'EXPERIMENT':
        case 'APPLY':
          return 'other';
      }
    };
    for (const m of minds) {
      for (let T = prevTick + 1n; T <= tick; T++) {
        const order = state.get('order', `m/${T.toString()}/${m.actorId}`);
        if (order === undefined) continue;
        mindCreated += 1n;
        const kind = kindOf(order, T);
        byKind.set(kind, (byKind.get(kind) ?? 0n) + 1n);
        if (kind === 'trade') intentsSet += 1n;
        consider.push(order);
        seen.add(order.orderId);
      }
    }
    for (const id of this.#live) {
      if (seen.has(id)) continue;
      const order = state.get('order', id);
      if (order !== undefined) consider.push(order);
    }
    // principal orders accepted today: "o/<acceptSeq>"
    const acceptNow = int(state.get('counters', 'counters')?.acceptSeq);
    const acceptPrev = int(prev.get('counters', 'counters')?.acceptSeq);
    let principalCreated = 0n;
    for (let n = acceptPrev + 1n; n <= acceptNow; n++) {
      const order = state.get('order', `o/${n.toString()}`);
      if (order === undefined) continue; // a cancel makes no order
      principalCreated += 1n;
      if (!seen.has(order.orderId)) consider.push(order);
    }
    const live = new Set<string>();
    const byActor = new Map<string, OrderRow[]>();
    for (const order of consider) {
      const mind = order.issuer[0] === 'sys/mind';
      if (mind) byActor.set(order.actorId, [...(byActor.get(order.actorId) ?? []), order]);
      if (!isTerminal(order)) {
        live.add(order.orderId);
        continue;
      }
      const ended = int(order.resultTick);
      if (ended <= prevTick || ended > tick) continue;
      count(mind ? mindOutcomes : principalOutcomes, order);
    }
    // deliveries: an NPC sells a resource at a settlement other than the one where it last bought it.
    // An NPC's orders run one after another, so each starts where the previous one ended (the first
    // where its body stood at the previous boundary) and a MOVE ends on its cell; after an order that
    // failed on its way the place is unknown, and the body's cell at the end of the day stands in.
    const deliveries: Delivery[] = [];
    for (const [actor, orders] of byActor) {
      const sorted = [...orders].sort((a, b) => {
        const ta = madeAt(a.orderId);
        const tb = madeAt(b.orderId);
        return ta < tb ? -1 : ta > tb ? 1 : 0;
      });
      const bodyNow = state.get('body', actor);
      const fallback = bodyNow === undefined ? null : `${bodyNow.x},${bodyNow.y}`;
      let pos: string | null = this.#cellAt.get(actor) ?? fallback;
      for (const order of sorted) {
        const ended = isTerminal(order) ? int(order.resultTick) : -1n;
        const doneToday = order.status === 'completed' && ended > prevTick && ended <= tick;
        let cell = pos;
        for (const stage of order.plan ?? []) {
          for (const op of stage.ops) {
            if (op.kind === 'MOVE') cell = `${op.toX},${op.toY}`;
            if (!doneToday || (op.kind !== 'BUY' && op.kind !== 'SELL')) continue;
            const where = settlementAtCell.get(cell ?? fallback ?? '') ?? null;
            if (where === null) continue;
            if (op.kind === 'BUY') {
              this.#lastBuy.set(actor, { resource: op.resource, at: where });
              continue;
            }
            const bought = this.#lastBuy.get(actor);
            if (bought === undefined || bought.resource !== op.resource) continue;
            this.#lastBuy.delete(actor);
            if (bought.at === where) continue;
            delivered += 1n;
            deliveredBy.add(actor);
            deliveries.push({ actor, resource: op.resource, from: bought.at, to: where, qty: op.qty, tick: ended.toString() });
            const route = `${bought.at}>${where}`;
            if (!this.#routes.has(route)) {
              this.#routes.add(route);
              emit(
                'trade-route-opened',
                bought.at,
                { from: bought.at, to: where, resource: op.resource, actor },
                evidence(ended, [
                  { table: 'order', key: order.orderId },
                  { table: 'mind', key: actor },
                ]),
              );
            }
          }
        }
        pos = order.status === 'completed' ? cell : finalCell(order.plan) === null ? pos : null;
      }
    }
    for (const b of state.rows('body')) this.#cellAt.set(b.actorId, `${b.x},${b.y}`);
    let endedUndelivered = 0n;
    for (const [actor, intent] of this.#intents) {
      if (!sameIntent(intent, intentsNow.get(actor) ?? null) && !deliveredBy.has(actor)) endedUndelivered += 1n;
    }

    // thinks and rests on the recorded path: each think rewrites the NPC's mind row once in its tick commit
    let thinks: bigint | null = null;
    if (commits !== undefined) {
      thinks = 0n;
      for (const c of commits) if (c.record.kind === 'tick') for (const ch of c.record.control) if (ch.table === 'mind') thinks += 1n;
    }

    // --- resources and invariants ---
    const problems: string[] = [];
    const totals = new Map<string, bigint>(RESOURCES.map((r) => [r, 0n]));
    let negative = false;
    for (const b of state.rows('balance')) {
      const q = int(b.qty);
      if (q < 0n) negative = true;
      totals.set(b.resource, (totals.get(b.resource) ?? 0n) + q);
    }
    const resources = {} as { [R in (typeof RESOURCES)[number]]: ResourceMetrics };
    for (const r of RESOURCES) {
      const l = state.get('ledger', r);
      const p = prev.get('ledger', r);
      const total = totals.get(r) ?? 0n;
      // every source and sink the ledger row has (rules-m5 §4b added sinks.build), so a new flow cannot be missed
      const sources = flowsOf(l?.sources, p?.sources);
      const sinks = flowsOf(l?.sinks, p?.sinks);
      const expected = int(l?.genesis) + sources.sum - sinks.sum;
      if (expected !== total) problems.push(`${r}: holdings ${total.toString()} != genesis + sources - sinks ${expected.toString()}`);
      resources[r] = {
        total: total.toString(),
        genesis: l?.genesis ?? '0',
        sources: sources.total,
        sinks: sinks.total,
        today: { sources: sources.today, sinks: sinks.today },
      };
    }
    const pops = state.rows('population');
    const sum = (f: (p: (typeof pops)[number]) => string): bigint => pops.reduce((s, p) => s + int(f(p)), 0n);
    const startTotal = BigInt(pops.length) * BigInt(params.population.start);
    const populationOk = sum((p) => p.count) === startTotal + sum((p) => p.births) - sum((p) => p.deaths) && sum((p) => p.migratedIn) === sum((p) => p.migratedOut);
    if (!populationOk) problems.push('population: counts, births, deaths or migrations do not balance');
    if (negative) problems.push('a balance is negative');
    const priceMin = BigInt(params.market.priceMin);
    const priceMax = BigInt(params.market.priceMax);
    let pricesOk = true;
    for (const m of state.rows('market')) for (const r of TRADED) if (int(m.prices[r]) < priceMin || int(m.prices[r]) > priceMax) pricesOk = false;
    if (!pricesOk) problems.push('a price is outside [priceMin, priceMax]');

    const rows: { [table: string]: string } = {};
    for (const t of [...state.tableSet.state, ...state.tableSet.control]) rows[t] = String(state.size(t));

    this.#prev = state;
    this.#live = live;
    this.#intents = intentsNow;
    this.#chronicle.push(...events);
    return {
      day: day.toString(),
      tick: tick.toString(),
      year: divNonNeg(day, this.#daysPerYear).toString(),
      season: divNonNeg(day % this.#daysPerYear, this.#daysPerSeason).toString(),
      settlements,
      npcs: { count: String(npcs.length), coin: distribution(coins), value: distribution(values), hunger: distribution(hungers), knownMarkets: distribution(known) },
      activity: {
        thinks: thinks === null ? null : thinks.toString(),
        rests: thinks === null ? null : (thinks - mindCreated > 0n ? thinks - mindCreated : 0n).toString(),
        mindOrders: { created: mindCreated.toString(), byKind: Object.fromEntries(ORDER_KINDS.map((k) => [k, (byKind.get(k) ?? 0n).toString()])) as { [K in OrderKind]: string } },
        mindOutcomes: outcomesOf(mindOutcomes),
        principalOrders: { created: principalCreated.toString(), outcomes: outcomesOf(principalOutcomes) },
        intents: { set: intentsSet.toString(), delivered: delivered.toString(), endedUndelivered: endedUndelivered.toString(), active: String(intentsNow.size) },
        deliveries,
      },
      resources,
      research: researchMetricsOf(state, prevTick, tick),
      rows,
      invariants: { resources: !problems.some((p) => RESOURCES.some((r) => p.startsWith(`${r}:`))), population: populationOk, nonNegative: !negative, prices: pricesOk, problems },
      events,
    };
  }
}
