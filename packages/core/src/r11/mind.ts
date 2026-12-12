import { canonicalize, divNonNeg, draw64, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { TRADED, g2Numbers } from '../g2/params.ts';
import type { Traded } from '../g2/params.ts';
import { limitsOf } from '../params.ts';
import { rootCost, spanOf, stageCost } from '../r2/schema.ts';
import { WorldState } from '../state.ts';
import type { StateDraft } from '../state.ts';
import type { BeliefRow, G2Env, JobRow, MindRow, Op, OrderRow, Stage, TradeIntent, TradedAmounts } from '../types.ts';
import { availableStock, dayOf, seasonOf } from './calendar.ts';
import { firstDueTick } from './muse.ts';
import { bidOf, marketDepth } from './ops.ts';

// The Controller of internally controlled NPCs (phase1-rules-m2 §5, §6;
// phase1-rules-m3 §7; under r11 also phase2-rules-m4 §3, §4: crafting to sell,
// buying its materials, and the coin a purchase for gain may spend).
//
// The Controller is split in two so that what an NPC may know is enforced by
// construction: `perceive` copies the perception view out of the state into a
// plain, frozen value, and `decide` — the Controller proper — receives nothing
// but that value and the world's constants (seed, active rules digest, a few
// Parameters). It has no handle on the state, so a row outside the view cannot
// influence its choice. The belief update of phase1-rules-m3 §7.2 is likewise a
// pure function of the view (`beliefsAfter`).

/** The issuer principal of every mind order (phase1-rules-m2 §5). */
export const MIND_ISSUER = 'sys/mind';

/** One cell of the sight window. */
export type ViewCell = { readonly x: string; readonly y: string; readonly terrain: string; readonly passable: boolean };
/** One site of the sight window, with its actual stock avail(T) (phase1-rules-m1 §5). */
export type ViewSite = { readonly x: string; readonly y: string; readonly kind: string; readonly avail: string };
/**
 * The market of a settlement whose centre is in the window: its current (ask)
 * prices and its published depth (phase1-rules-m3 §4, §7.1). Bid prices follow
 * from the asks and bidPerMille.
 */
export type ViewMarket = {
  readonly settlementId: string;
  readonly x: string;
  readonly y: string;
  readonly prices: TradedAmounts;
  readonly bidDepth: TradedAmounts;
  readonly askDepth: TradedAmounts;
};
/**
 * A row of the market board of a settlement whose centre is in the window
 * (phase1-rules-m4 §3, §8.1): what the rumour brought `host` about `about`.
 */
export type ViewBoard = {
  readonly host: string;
  readonly about: string;
  readonly x: string;
  readonly y: string;
  readonly prices: TradedAmounts;
  readonly bidDepth: TradedAmounts;
  readonly askDepth: TradedAmounts;
  readonly seenAt: string;
};
/** One remembered market (a belief row without its actorId, phase1-rules-m3 §3, §7.2). */
export type ViewBelief = {
  readonly settlementId: string;
  readonly x: string;
  readonly y: string;
  readonly prices: TradedAmounts;
  readonly bidDepth: TradedAmounts;
  readonly askDepth: TradedAmounts;
  readonly seenAt: string;
};

/**
 * The whole map: terrain initials and passability ("1"/"0") per row y,
 * phase1-rules-m3 §7.1 (geography is shared knowledge). One frozen value per
 * cell table, shared by every view of that map.
 */
export type MapView = {
  readonly width: string;
  readonly height: string;
  readonly terrain: readonly string[];
  readonly passable: readonly string[];
};

/**
 * Everything an NPC perceives when it thinks at tick T (phase1-rules-m2 §6.2,
 * phase1-rules-m3 §7.1), as plain strings: itself (holdings, vital, position,
 * home, traits, its own beliefs, intent and last order), the sight window
 * (cells, sites with avail(T), settlement centres, their markets' current
 * prices and depth, their market boards), the whole map's terrain and the
 * calendar. Nothing else.
 */
export type PerceptionView = {
  readonly actorId: string;
  readonly tick: string;
  readonly day: string;
  readonly season: string;
  readonly position: { readonly x: string; readonly y: string };
  readonly holdings: { readonly coin: string; readonly grain: string; readonly ore: string; readonly tools: string; readonly wood: string };
  readonly vital: { readonly fatigue: string; readonly hunger: string; readonly toolWear: string };
  readonly home: string;
  readonly traits: { readonly caution: string; readonly diligence: string; readonly thrift: string };
  /** Cells of the window in row-major order (y, then x); cells outside the map are absent. */
  readonly cells: readonly ViewCell[];
  /** Sites of the window in row-major order. */
  readonly sites: readonly ViewSite[];
  /** Settlement centres in the window, in settlement-id byte order. */
  readonly centres: readonly { readonly x: string; readonly y: string }[];
  /** Markets of the settlements whose centre is in the window, in settlement-id byte order. */
  readonly markets: readonly ViewMarket[];
  /** The NPC's own beliefs, in settlement-id byte order (other NPCs' beliefs are not perceived). */
  readonly beliefs: readonly ViewBelief[];
  /** The board rows of the settlements whose centre is in the window, by (host, about) byte order (phase1-rules-m4 §8.1). */
  readonly boards: readonly ViewBoard[];
  /** The NPC's own trade intent (its mind row, phase1-rules-m3 §7.5), before this think. */
  readonly intent: TradeIntent | null;
  /**
   * The market op of the NPC's last mind order when that order ended MARKET_EMPTY
   * (phase1-rules-m3 §7.2 "失敗からの学習"): the side and resource of its last op and
   * the settlement whose centre is the plan's final position; otherwise null.
   */
  readonly lastFailure: MarketFailure | null;
  /** The whole map. */
  readonly map: MapView;
};

/** A market op of the NPC's own that failed MARKET_EMPTY (phase1-rules-m3 §7.2). */
export type MarketFailure = { readonly settlementId: string; readonly side: 'SELL' | 'BUY'; readonly resource: string };

/** The world constants the Controller may use besides the view (not rows of the state). */
export type MindConstants = {
  readonly seed: string;
  /** The active rules digest (phase1-rules-m2 §6.6: the draw is keyed by it). */
  readonly rulesDigest: string;
  readonly sightRadius: bigint;
  readonly maxStages: bigint;
  /**
   * The structural limits a plan is cut down to (phase1-rules-m2 §6.7, profile v2 §6.4 step 1). `tickBudget`
   * is the cap on cost(0): min(tickBudget, mindBudget) (phase2-rules-m1 §12), so that every mind job fits the
   * mind pool and none is deferred at its head for ever.
   */
  readonly tickBudget: bigint;
  readonly rootBudget: bigint;
  readonly maxSpanTicks: bigint;
  readonly ticksPerStep: bigint;
  readonly ticksPerDay: bigint;
  readonly restTicks: bigint;
  /** phase1-rules-m3 §2. */
  readonly stepCost: bigint;
  readonly bidPerMille: bigint;
  readonly maxTradeQty: bigint;
  readonly keep: Readonly<Record<Traded, bigint>>;
  /** phase2-rules-m4 §2: keep.coin, the coin a purchase for gain leaves in hand. */
  readonly keepCoin: bigint;
};

/** What the Controller decided. */
export type Decision =
  | {
      readonly kind: 'rest';
      readonly key: 'rest';
      readonly utility: bigint;
      readonly thinkAt: string;
      /** The candidate whose plan was cut down to no stage at all (phase1-rules-m2 §6.7), or null for a chosen rest. */
      readonly truncatedFrom: string | null;
      /** The trade intent after this think (phase1-rules-m3 §7.5). */
      readonly intent: TradeIntent | null;
    }
  | {
      readonly kind: 'act';
      readonly key: string;
      readonly utility: bigint;
      /** The destination "x,y" and the path to it, p_1 … p_n (n = dist). */
      readonly goal: string;
      readonly path: readonly string[];
      readonly plan: readonly Stage[];
      readonly expiresTick: string;
      readonly thinkAt: string;
      /** The trade intent after this think (phase1-rules-m3 §7.5). */
      readonly intent: TradeIntent | null;
    };

/** A view row the rules guarantee is there. */
function must<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new InvariantError(`thinking needs ${what}`);
  return row;
}

/** The constants of a g2 world's Controller under the active rules digest. */
export function mindConstants(env: G2Env, rulesDigest: string): MindConstants {
  const n = g2Numbers(env.params);
  const limits = limitsOf(env.params);
  return {
    seed: env.seed,
    rulesDigest,
    sightRadius: n.sightRadius,
    maxStages: limits.maxStages,
    tickBudget: limits.tickBudget < n.mindBudget ? limits.tickBudget : n.mindBudget,
    rootBudget: limits.rootBudget,
    maxSpanTicks: limits.maxSpanTicks,
    ticksPerStep: n.ticksPerStep,
    ticksPerDay: n.ticksPerDay,
    restTicks: n.restTicks,
    stepCost: n.stepCost,
    bidPerMille: n.bidPerMille,
    maxTradeQty: n.maxTradeQty,
    keep: n.keep,
    keepCoin: n.keepCoin,
  };
}

// ---------------------------------------------------------------------------
// The whole map (phase1-rules-m3 §7.1, §7.3)
// ---------------------------------------------------------------------------

/** A small non-negative decimal (a coordinate of the map) as an array index. */
function indexOf(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) n = n * 10 + (text.charCodeAt(i) - 48);
  return n;
}

const LETTER: { readonly [terrain: string]: string } = { water: 'w', plains: 'p', forest: 'f', hills: 'h', mountain: 'm' };

/** The map of the cell rows: x from 0 while "x,0" exists, y from 0 while "0,y" exists. */
function mapFromCells(reader: WorldState | StateDraft): MapView {
  let width = 0n;
  while (reader.get('cell', `${width.toString()},0`) !== undefined) width += 1n;
  let height = 0n;
  while (reader.get('cell', `0,${height.toString()}`) !== undefined) height += 1n;
  const terrain: string[] = [];
  const passable: string[] = [];
  for (let y = 0n; y < height; y += 1n) {
    let t = '';
    let p = '';
    for (let x = 0n; x < width; x += 1n) {
      const cell = reader.get('cell', `${x.toString()},${y.toString()}`);
      t += cell === undefined ? '?' : (LETTER[cell.terrain ?? ''] ?? '?');
      p += cell?.passable === true ? '1' : '0';
    }
    terrain.push(t);
    passable.push(p);
  }
  return Object.freeze({ width: width.toString(), height: height.toString(), terrain: Object.freeze(terrain), passable: Object.freeze(passable) });
}

const mapMemo = new Map<string, MapView>();

/** The map of a state, memoized by the hash of its cell table (cells never change under the rules). */
function mapOf(reader: WorldState | StateDraft): MapView {
  const hash = reader instanceof WorldState ? reader.tableHash('cell') : reader.cleanTableHash('cell');
  if (hash === undefined) return mapFromCells(reader);
  let map = mapMemo.get(hash);
  if (map === undefined) {
    map = mapFromCells(reader);
    if (mapMemo.size >= 16) mapMemo.clear();
    mapMemo.set(hash, map);
  }
  return map;
}

/** Distance (-1: unreachable) and parent (-1: none) of every cell, by index y·width + x. */
type MapSearch = { readonly dist: Int32Array; readonly parent: Int32Array; readonly width: number };

const searchMemo = new WeakMap<MapView, Map<number, MapSearch>>();

/**
 * Breadth-first search over the passable cells of the whole map from (x, y),
 * neighbours (+1,0), (0,+1), (−1,0), (0,−1), the first reacher as parent
 * (phase1-rules-m2 §6.3 applied to the whole map, phase1-rules-m3 §7.3). The
 * start is searched from whatever its own passability. Memoized per map and start.
 */
export function searchMap(map: MapView, x: string, y: string): MapSearch {
  const width = indexOf(map.width);
  const height = indexOf(map.height);
  const start = indexOf(y) * width + indexOf(x);
  let bySource = searchMemo.get(map);
  if (bySource === undefined) {
    bySource = new Map();
    searchMemo.set(map, bySource);
  }
  const known = bySource.get(start);
  if (known !== undefined) return known;
  const dist = new Int32Array(width * height).fill(-1);
  const parent = new Int32Array(width * height).fill(-1);
  const open = (cx: number, cy: number): boolean => cx >= 0 && cy >= 0 && cx < width && cy < height && map.passable[cy]?.charAt(cx) === '1';
  // the queue keeps each cell's index and coordinates (no division needed to recover them)
  const queue: { readonly at: number; readonly x: number; readonly y: number }[] = [{ at: start, x: indexOf(x), y: indexOf(y) }];
  dist[start] = 0;
  for (let head = 0; head < queue.length; head++) {
    const cell = queue[head];
    if (cell === undefined) break;
    const { at, x: ax, y: ay } = cell;
    const d = dist[at] ?? 0;
    for (const [dx, dy] of [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ] as const) {
      const nx = ax + dx;
      const ny = ay + dy;
      if (!open(nx, ny)) continue;
      const next = ny * width + nx;
      if ((dist[next] ?? 0) !== -1) continue;
      dist[next] = d + 1;
      parent[next] = at;
      queue.push({ at: next, x: nx, y: ny });
    }
  }
  const result = { dist, parent, width };
  if (bySource.size >= 4096) bySource.clear();
  bySource.set(start, result);
  return result;
}

/** The whole-map distance from the search's start to "x,y", or null when unreachable. */
function mapDistance(search: MapSearch, x: string, y: string): bigint | null {
  const d = search.dist[indexOf(y) * search.width + indexOf(x)] ?? -1;
  return d < 0 ? null : BigInt(d);
}

/**
 * The whole-map steps between two cells of a state (phase1-rules-m3 §7.3; the rumour's
 * `dist`, phase1-rules-m4 §7), or null when `to` cannot be reached from `from`.
 */
export function mapSteps(reader: WorldState | StateDraft, from: { readonly x: string; readonly y: string }, to: { readonly x: string; readonly y: string }): bigint | null {
  return mapDistance(searchMap(mapOf(reader), from.x, from.y), to.x, to.y);
}

/** "x,y" of a cell index. */
function keyOfIndex(at: number, width: number): string {
  let y = 0;
  let rest = at;
  while (rest >= width) {
    rest -= width;
    y += 1;
  }
  return `${String(rest)},${String(y)}`;
}

/** The whole-map path p_1 … p_n from the search's start to "x,y" (excluding the start). */
function mapPath(search: MapSearch, x: string, y: string): string[] {
  const path: string[] = [];
  for (let at = indexOf(y) * search.width + indexOf(x); (search.parent[at] ?? -1) !== -1; at = search.parent[at] ?? -1) {
    path.unshift(keyOfIndex(at, search.width));
  }
  return path;
}

// ---------------------------------------------------------------------------
// Perception (phase1-rules-m2 §6.2, phase1-rules-m3 §7.1)
// ---------------------------------------------------------------------------

/**
 * Copy the perception view of `actorId` at tick T out of the state. Reads the
 * actor's own balance, vital, body, npc and belief rows, the site rows of the
 * sight window (Chebyshev distance <= sightRadius), the settlement rows (for
 * the centres inside the window) and the market rows of those settlements, and
 * the cell table (the whole map) — nothing else.
 */
export function perceive(reader: WorldState | StateDraft, env: G2Env, actorId: string, T: bigint): PerceptionView {
  const n = g2Numbers(env.params);
  const day = dayOf(n, T);
  const body = must(reader.get('body', actorId), `the body of ${actorId}`);
  const vital = must(reader.get('vital', actorId), `the vital row of ${actorId}`);
  const npc = must(reader.get('npc', actorId), `the npc row of ${actorId}`);
  const qty = (resource: string): string => reader.get('balance', [actorId, resource])?.qty ?? '0';
  const map = mapOf(reader);
  const px = BigInt(body.x);
  const py = BigInt(body.y);
  const R = n.sightRadius;
  const width = BigInt(map.width);
  const height = BigInt(map.height);
  const cells: ViewCell[] = [];
  const sites: ViewSite[] = [];
  const terrainName: { readonly [letter: string]: string } = { w: 'water', p: 'plains', f: 'forest', h: 'hills', m: 'mountain' };
  for (let y = py - R; y <= py + R; y += 1n) {
    for (let x = px - R; x <= px + R; x += 1n) {
      if (x < 0n || y < 0n || x >= width || y >= height) continue; // the window is clipped to the map
      const row = indexOf(y.toString());
      const col = indexOf(x.toString());
      const key = `${x.toString()},${y.toString()}`;
      cells.push(
        Object.freeze({
          x: x.toString(),
          y: y.toString(),
          terrain: terrainName[map.terrain[row]?.charAt(col) ?? ''] ?? '',
          passable: map.passable[row]?.charAt(col) === '1',
        }),
      );
      const site = reader.get('site', key);
      if (site !== undefined) sites.push(Object.freeze({ x: site.x, y: site.y, kind: site.kind, avail: toIntString(availableStock(n, site, day)) }));
    }
  }
  const centres: { x: string; y: string }[] = [];
  const markets: ViewMarket[] = [];
  const beliefs: ViewBelief[] = [];
  const boards: ViewBoard[] = [];
  const settlements = reader.rows('settlement');
  for (const s of settlements) {
    const dx = BigInt(s.x) - px;
    const dy = BigInt(s.y) - py;
    if ((dx < 0n ? -dx : dx) <= R && (dy < 0n ? -dy : dy) <= R) {
      centres.push(Object.freeze({ x: s.x, y: s.y }));
      // its market board (phase1-rules-m4 §8.1): every row board[s, u]
      for (const u of settlements) {
        const board = reader.get('board', [s.settlementId, u.settlementId]);
        if (board === undefined) continue;
        boards.push(
          Object.freeze({
            host: board.host,
            about: board.about,
            x: board.x,
            y: board.y,
            prices: Object.freeze({ ...board.prices }),
            bidDepth: Object.freeze({ ...board.bidDepth }),
            askDepth: Object.freeze({ ...board.askDepth }),
            seenAt: board.seenAt,
          }),
        );
      }
      const market = must(reader.get('market', s.settlementId), `the market of ${s.settlementId}`);
      const depth = marketDepth((r) => BigInt(reader.get('balance', [s.settlementId, r])?.qty ?? '0'), market.prices, n.bidPerMille, n.target);
      markets.push(
        Object.freeze({
          settlementId: s.settlementId,
          x: s.x,
          y: s.y,
          prices: Object.freeze({ ...market.prices }),
          bidDepth: Object.freeze(depth.bidDepth),
          askDepth: Object.freeze(depth.askDepth),
        }),
      );
    }
    // the NPC's own beliefs: at most one row per settlement
    const belief = reader.get('belief', [actorId, s.settlementId]);
    if (belief !== undefined) {
      beliefs.push(
        Object.freeze({
          settlementId: belief.settlementId,
          x: belief.x,
          y: belief.y,
          prices: Object.freeze({ ...belief.prices }),
          bidDepth: Object.freeze({ ...belief.bidDepth }),
          askDepth: Object.freeze({ ...belief.askDepth }),
          seenAt: belief.seenAt,
        }),
      );
    }
  }
  return Object.freeze({
    actorId,
    tick: toIntString(T),
    day: toIntString(day),
    season: toIntString(seasonOf(n, day)),
    position: Object.freeze({ x: body.x, y: body.y }),
    holdings: Object.freeze({ coin: qty('coin'), grain: qty('grain'), ore: qty('ore'), tools: qty('tools'), wood: qty('wood') }),
    vital: Object.freeze({ fatigue: vital.fatigue, hunger: vital.hunger, toolWear: vital.toolWear }),
    home: npc.home,
    traits: Object.freeze({ caution: npc.traits.caution, diligence: npc.traits.diligence, thrift: npc.traits.thrift }),
    cells: Object.freeze(cells),
    sites: Object.freeze(sites),
    centres: Object.freeze(centres),
    markets: Object.freeze(markets),
    beliefs: Object.freeze(beliefs),
    boards: Object.freeze(boards),
    intent: (() => {
      const intent = reader.get('mind', actorId)?.intent ?? null;
      return intent === null ? null : Object.freeze({ ...intent });
    })(),
    lastFailure: lastFailureOf(reader, actorId, body),
    map,
  });
}

/**
 * What the NPC knows of its own last mind order (phase1-rules-m3 §7.2): if the
 * order its mind row names has ended with MARKET_EMPTY, the side and resource of
 * the plan's last op and the settlement whose centre is the plan's final position
 * (the target of its last MOVE, or where the NPC stands when the plan has none —
 * it has not moved since). Null otherwise.
 */
function lastFailureOf(reader: WorldState | StateDraft, actorId: string, body: { readonly x: string; readonly y: string }): MarketFailure | null {
  const orderId = reader.get('mind', actorId)?.lastOrder ?? null;
  if (orderId === null) return null;
  const order = reader.get('order', orderId);
  if (order === undefined || order.status === 'pending' || order.status === 'waiting' || order.reason !== 'MARKET_EMPTY' || order.plan === undefined) return null;
  let x = body.x;
  let y = body.y;
  let last: Op | null = null;
  for (const stage of order.plan) {
    for (const op of stage.ops) {
      if (op.kind === 'MOVE') {
        x = op.toX;
        y = op.toY;
      }
      last = op;
    }
  }
  if (last === null || (last.kind !== 'SELL' && last.kind !== 'BUY')) return null;
  const settlement = reader.rows('settlement').find((row) => row.x === x && row.y === y);
  if (settlement === undefined) return null;
  return Object.freeze({ settlementId: settlement.settlementId, side: last.kind, resource: last.resource });
}

/**
 * The beliefs after the update of phase1-rules-m4 §8.2: (1) the NPC learns
 * from its last order (phase1-rules-m3 §7.2) — a market op that failed
 * MARKET_EMPTY sets the believed bidDepth (SELL) or askDepth (BUY) of that
 * resource at that settlement to "0", seenAt = T (phase1-rules-m4 §8c; no row
 * is created);
 * (2) it learns from the boards in its window, host by host and row by row in
 * (host, about) order: a board row about u replaces the belief about u when
 * there is none or the board was seen later (board.seenAt > belief.seenAt);
 * (3) every market in the window is remembered as it is now (seenAt = T,
 * created if new), overwriting what was learnt. Beliefs about other
 * settlements stay as they were. Settlement-id byte order.
 */
export function beliefsAfter(view: PerceptionView): ViewBelief[] {
  const out = new Map<string, ViewBelief>(view.beliefs.map((b) => [b.settlementId, b]));
  const failure = view.lastFailure;
  const failed = failure === null ? undefined : out.get(failure.settlementId);
  if (failure !== null && failed !== undefined) {
    const zero = (depth: TradedAmounts): TradedAmounts => ({ ...depth, [failure.resource]: '0' });
    // dated now (phase1-rules-m4 §8c), so that a board written before the failure cannot undo it
    out.set(
      failure.settlementId,
      failure.side === 'SELL'
        ? { ...failed, bidDepth: zero(failed.bidDepth), seenAt: view.tick }
        : { ...failed, askDepth: zero(failed.askDepth), seenAt: view.tick },
    );
  }
  for (const b of view.boards) {
    const known = out.get(b.about);
    if (known !== undefined && BigInt(b.seenAt) <= BigInt(known.seenAt)) continue;
    out.set(b.about, { settlementId: b.about, x: b.x, y: b.y, prices: b.prices, bidDepth: b.bidDepth, askDepth: b.askDepth, seenAt: b.seenAt });
  }
  for (const m of view.markets) {
    out.set(m.settlementId, { settlementId: m.settlementId, x: m.x, y: m.y, prices: m.prices, bidDepth: m.bidDepth, askDepth: m.askDepth, seenAt: view.tick });
  }
  return [...out.values()].sort((a, b) => (a.settlementId < b.settlementId ? -1 : a.settlementId > b.settlementId ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Decision (phase1-rules-m2 §6.3–§6.7, phase1-rules-m3 §7.3–§7.4)
// ---------------------------------------------------------------------------

/** Neighbour order of the search (phase1-rules-m2 §6.3). */
const NEIGHBOURS: readonly (readonly [bigint, bigint])[] = [
  [1n, 0n],
  [0n, 1n],
  [-1n, 0n],
  [0n, -1n],
];

/**
 * Breadth-first search over the passable cells of the window from the NPC's
 * position (phase1-rules-m2 §6.3): neighbours (+1,0), (0,+1), (−1,0), (0,−1);
 * a cell's parent is the cell that first reached it. Returns the distance and
 * parent of every reachable cell.
 */
export function searchWindow(view: PerceptionView): { readonly dist: ReadonlyMap<string, bigint>; readonly parent: ReadonlyMap<string, string> } {
  const passable = new Set(view.cells.filter((c) => c.passable).map((c) => `${c.x},${c.y}`));
  const start = `${view.position.x},${view.position.y}`;
  const dist = new Map<string, bigint>([[start, 0n]]);
  const parent = new Map<string, string>();
  const queue: { key: string; x: bigint; y: bigint }[] = [{ key: start, x: BigInt(view.position.x), y: BigInt(view.position.y) }];
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head];
    if (at === undefined) break;
    const d = dist.get(at.key) ?? 0n;
    for (const [dx, dy] of NEIGHBOURS) {
      const x = at.x + dx;
      const y = at.y + dy;
      if (x < 0n || y < 0n) continue;
      const key = `${x.toString()},${y.toString()}`;
      if (dist.has(key) || !passable.has(key)) continue;
      dist.set(key, d + 1n);
      parent.set(key, at.key);
      queue.push({ key, x, y });
    }
  }
  return { dist, parent };
}

/** The path p_1 … p_n from the start to `goal` (excluding the start). */
function pathTo(parent: ReadonlyMap<string, string>, start: string, goal: string): string[] {
  const path: string[] = [];
  for (let at = goal; at !== start; ) {
    path.unshift(at);
    const p = parent.get(at);
    if (p === undefined) throw new InvariantError(`no path to ${goal}`);
    at = p;
  }
  return path;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** The desires of phase1-rules-m2 §6.4, in thousandths. */
export function desiresOf(view: PerceptionView): { readonly F: bigint; readonly H: bigint; readonly W: bigint } {
  const grain = BigInt(view.holdings.grain);
  const wood = BigInt(view.holdings.wood);
  const ore = BigInt(view.holdings.ore);
  const tools = BigInt(view.holdings.tools);
  const hunger = BigInt(view.vital.hunger);
  const t = BigInt(view.traits.thrift);
  const F = min(1000n, 250n * hunger + 100n * max(0n, 5n - grain));
  const H = grain + 2n * wood + 3n * ore + 10n * tools;
  const W = min(1000n, max(0n, 300n + 40n * t - 5n * H));
  return { F, H, W };
}

/**
 * One candidate (phase1-rules-m2 §6.5, phase1-rules-m3 §7.4). `route` says how
 * its destination is reached: through the sight window (M2's sites and
 * centres) or over the whole map (a believed settlement centre).
 */
export type Candidate = {
  readonly key: string;
  readonly utility: bigint;
  readonly goal: string | null;
  readonly op: Op | null;
  readonly route: 'window' | 'map';
  /** For "trade:r:s:u": the intent it sets once its mind order is created (phase1-rules-m3 §7.5). */
  readonly intent?: TradeIntent;
};

/**
 * The trade intent at the start of thinking (phase1-rules-m3 §7.5): the NPC's
 * intent, dropped when it holds none of the resource any more or the intent
 * is past its untilTick.
 */
export function intentAtThinking(view: PerceptionView): TradeIntent | null {
  const intent = view.intent;
  if (intent === null) return null;
  const held = BigInt((view.holdings as Readonly<Record<string, string>>)[intent.resource] ?? '0');
  return held === 0n || BigInt(view.tick) > BigInt(intent.untilTick) ? null : intent;
}

/**
 * The carrier's only candidate (phase1-rules-m4 §8b): with a live intent whose
 * resource it holds, the NPC may only take it to "to" and sell it there, all of
 * it (keep is not held back): "sell:r:to" with q = min(hold_r, maxTradeQty,
 * bidDepth_b(to, r)). Null when that sale is impossible — no belief about "to",
 * "to" unreachable, or q = 0 — and the intent is then dropped.
 */
export function committedSale(view: PerceptionView, k: MindConstants, beliefs: readonly ViewBelief[], intent: TradeIntent): Candidate | null {
  const b = beliefs.find((x) => x.settlementId === intent.to);
  if (b === undefined || !(TRADED as readonly string[]).includes(intent.resource)) return null;
  const r = intent.resource as Traded;
  const travel = mapDistance(searchMap(view.map, view.position.x, view.position.y), b.x, b.y);
  if (travel === null) return null;
  const held = BigInt(view.holdings[r]);
  const q = min(min(held, k.maxTradeQty), BigInt(b.bidDepth[r]));
  if (q < 1n) return null;
  return {
    key: `sell:${r}:${b.settlementId}`,
    utility: 150n + divNonNeg(bidOf(BigInt(b.prices[r]), k.bidPerMille) * q, 2n) + 10n * BigInt(view.traits.thrift) - k.stepCost * travel,
    goal: `${b.x},${b.y}`,
    op: { kind: 'SELL', resource: r, qty: q.toString() },
    route: 'map',
  };
}

/** The terms of phase2-rules-m4 §3 for a thinking NPC: crafting to sell and the coin it may spend for gain. */
export type CraftSale = {
  /** bestBid(r): the highest believed bid among markets that buy r (bidDepth_b ≥ 1), or 0. */
  readonly bestBid: Readonly<Record<'ore' | 'tools' | 'wood', bigint>>;
  /** mt: the first market in settlementId byte order that buys tools at bestBid(tools), or null. */
  readonly mt: string | null;
  /** Crafting to sell is open (K): tools ≥ 1, mt exists, tools − keep[tools] < bidDepth_b(mt, tools). */
  readonly open: boolean;
  /** bestBid(tools) − 2 × bestBid(wood) − bestBid(ore) when open, else 0. */
  readonly M: bigint;
  /** min(600, 20 × M) when M ≥ 1, else 0. */
  readonly S: bigint;
  /** max(0, coin − keep.coin) (R). */
  readonly spendable: bigint;
};

/**
 * The added terms of thinking (phase2-rules-m4 §3), computed after the belief update and the intent check.
 * `beliefs` are the updated beliefs (`beliefsAfter`), in settlementId byte order.
 */
export function craftSaleOf(view: PerceptionView, k: MindConstants, beliefs: readonly ViewBelief[]): CraftSale {
  const tools = BigInt(view.holdings.tools);
  const coin = BigInt(view.holdings.coin);
  const bestBid = { ore: 0n, tools: 0n, wood: 0n };
  let mt: ViewBelief | null = null;
  for (const b of beliefs) {
    for (const r of ['ore', 'tools', 'wood'] as const) {
      if (BigInt(b.bidDepth[r]) < 1n) continue;
      const bid = bidOf(BigInt(b.prices[r]), k.bidPerMille);
      if (bid > bestBid[r]) {
        bestBid[r] = bid;
        if (r === 'tools') mt = b; // the first market (in settlementId order) at the highest bid
      }
    }
  }
  const open = tools >= 1n && mt !== null && tools - k.keep.tools < BigInt(mt.bidDepth.tools);
  const M = open ? bestBid.tools - 2n * bestBid.wood - bestBid.ore : 0n;
  const S = M >= 1n ? min(600n, 20n * M) : 0n;
  return { bestBid, mt: mt === null ? null : mt.settlementId, open, M, S, spendable: max(0n, coin - k.keepCoin) };
}

/**
 * Every candidate of the view with its utility, in no particular order:
 * harvest, chop, mine and craft through the window, sell / buygrain / buytools
 * / trade towards believed markets over the whole map (quantities capped by the
 * believed depth, phase1-rules-m3 §7.4), and rest. `beliefs` are the updated
 * beliefs (`beliefsAfter`), `intent` the trade intent at the start of thinking.
 * A carrier (phase1-rules-m4 §8b) has a single candidate, its committed sale;
 * when that sale is impossible its intent is dropped and it chooses as anyone.
 * Under r11 (phase2-rules-m4 §4) the NPC also crafts to sell ("craftsell"), buys
 * the materials for it ("buymat"), and a trade spends only `spendable`.
 */
export function candidatesOf(
  view: PerceptionView,
  dist: ReadonlyMap<string, bigint>,
  k: MindConstants,
  beliefs: readonly ViewBelief[],
  intent: TradeIntent | null = intentAtThinking(view),
): Candidate[] {
  if (intent !== null) {
    const sale = committedSale(view, k, beliefs, intent);
    if (sale !== null) return [sale];
  }
  const { F, W } = desiresOf(view);
  const hold: Record<Traded | 'coin', bigint> = {
    coin: BigInt(view.holdings.coin),
    grain: BigInt(view.holdings.grain),
    ore: BigInt(view.holdings.ore),
    tools: BigInt(view.holdings.tools),
    wood: BigInt(view.holdings.wood),
  };
  const fatigue = BigInt(view.vital.fatigue);
  const c = BigInt(view.traits.caution);
  const d = BigInt(view.traits.diligence);
  const t = BigInt(view.traits.thrift);
  const step = k.stepCost;
  const half = divNonNeg(W, 2n);
  const out: Candidate[] = [];
  const sale = craftSaleOf(view, k, beliefs);
  for (const s of view.sites) {
    const key = `${s.x},${s.y}`;
    const steps = dist.get(key);
    if (steps === undefined || BigInt(s.avail) < 1n) continue;
    const work: Op = { kind: 'WORK', site: key };
    if (s.kind === 'field') out.push({ key: `harvest:${key}`, utility: F + half + 10n * d - step * steps, goal: key, op: work, route: 'window' });
    else if (s.kind === 'woodlot') {
      // phase2-rules-m4 §4: 400 for one's own tool, S for one to sell
      const Nw = hold.wood >= 2n ? 0n : hold.tools === 0n ? 400n : sale.S;
      out.push({ key: `chop:${key}`, utility: Nw + half + 10n * d - step * steps, goal: key, op: work, route: 'window' });
    } else if (s.kind === 'mine') {
      const No = hold.ore >= 1n ? 0n : hold.tools === 0n ? 400n : sale.S;
      out.push({ key: `mine:${key}`, utility: No + half + 10n * d - step * steps - 10n * c, goal: key, op: work, route: 'window' });
    }
  }
  if (hold.tools === 0n && hold.wood >= 2n && hold.ore >= 1n) {
    for (const centre of view.centres) {
      const key = `${centre.x},${centre.y}`;
      const steps = dist.get(key);
      if (steps === undefined) continue;
      out.push({ key: `craft:${key}`, utility: 900n - step * steps, goal: key, op: { kind: 'CRAFT', recipe: 'tools' }, route: 'window' });
    }
  }
  // crafting to sell (phase2-rules-m4 §4): M ≥ 1 implies that it is open, hence tools ≥ 1
  if (sale.M >= 1n && hold.wood >= 2n && hold.ore >= 1n) {
    for (const centre of view.centres) {
      const key = `${centre.x},${centre.y}`;
      const steps = dist.get(key);
      if (steps === undefined) continue;
      out.push({ key: `craftsell:${key}`, utility: 200n + sale.S - step * steps, goal: key, op: { kind: 'CRAFT', recipe: 'tools' }, route: 'window' });
    }
  }

  // markets the NPC believes in (phase1-rules-m3 §7.4), reached over the whole map
  const here = searchMap(view.map, view.position.x, view.position.y);
  const ask = (b: ViewBelief, r: Traded): bigint => BigInt(b.prices[r]);
  const bid = (b: ViewBelief, r: Traded): bigint => bidOf(ask(b, r), k.bidPerMille);
  const bidDepth = (b: ViewBelief, r: Traded): bigint => BigInt(b.bidDepth[r]);
  const askDepth = (b: ViewBelief, r: Traded): bigint => BigInt(b.askDepth[r]);
  // buying the materials of a craft to sell (phase2-rules-m4 §4); M may be below 1
  if (sale.open && (hold.wood < 2n || hold.ore < 1n)) {
    for (const b of beliefs) {
      const travel = mapDistance(here, b.x, b.y);
      if (travel === null) continue;
      const Ms = sale.bestBid.tools - 2n * ask(b, 'wood') - ask(b, 'ore');
      if (Ms < 1n) continue;
      for (const r of ['wood', 'ore'] as const) {
        const lack = (r === 'wood' ? 2n : 1n) - hold[r];
        if (lack < 1n) continue;
        const q = min(min(k.maxTradeQty, askDepth(b, r)), divNonNeg(sale.spendable, ask(b, r)));
        if (q < lack) continue;
        out.push({
          key: `buymat:${r}:${b.settlementId}`,
          utility: 200n + min(600n, 20n * Ms) - step * travel,
          goal: `${b.x},${b.y}`,
          op: { kind: 'BUY', resource: r, qty: q.toString() },
          route: 'map',
        });
      }
    }
  }
  for (const b of beliefs) {
    const travel = mapDistance(here, b.x, b.y);
    if (travel === null) continue;
    const goal = `${b.x},${b.y}`;
    const s = b.settlementId;
    for (const r of TRADED) {
      if (hold[r] <= k.keep[r]) continue;
      const q = min(min(hold[r] - k.keep[r], k.maxTradeQty), bidDepth(b, r));
      if (q < 1n) continue;
      out.push({
        key: `sell:${r}:${s}`,
        utility: 150n + divNonNeg(bid(b, r) * q, 2n) + 10n * t - step * travel,
        goal,
        op: { kind: 'SELL', resource: r, qty: q.toString() },
        route: 'map',
      });
    }
    const grainQ = min(min(4n, k.maxTradeQty), min(askDepth(b, 'grain'), divNonNeg(hold.coin, ask(b, 'grain'))));
    if (hold.grain < 3n && grainQ >= 1n) {
      out.push({ key: `buygrain:${s}`, utility: F + 100n - step * travel, goal, op: { kind: 'BUY', resource: 'grain', qty: grainQ.toString() }, route: 'map' });
    }
    if (hold.tools === 0n && hold.coin >= ask(b, 'tools') && askDepth(b, 'tools') >= 1n) {
      out.push({ key: `buytools:${s}`, utility: 700n - step * travel, goal, op: { kind: 'BUY', resource: 'tools', qty: '1' }, route: 'map' });
    }
    const fromS = searchMap(view.map, b.x, b.y);
    for (const u of beliefs) {
      if (u.settlementId === s) continue;
      const D = mapDistance(fromS, u.x, u.y);
      if (D === null) continue;
      for (const r of TRADED) {
        const profit = bid(u, r) - ask(b, r);
        // phase2-rules-m4 §4: spendable, not coin
        const q = min(min(k.maxTradeQty, divNonNeg(sale.spendable, ask(b, r))), min(askDepth(b, r), bidDepth(u, r)));
        if (profit < 1n || q < 1n) continue;
        out.push({
          key: `trade:${r}:${s}:${u.settlementId}`,
          utility: 100n + 5n * profit * q + 20n * t - step * (travel + D),
          goal,
          op: { kind: 'BUY', resource: r, qty: q.toString() },
          route: 'map',
          // the walk plus one think per stage-bounded order on the way (phase1-rules-m4 §8b)
          intent: { resource: r, from: s, to: u.settlementId, untilTick: toIntString(BigInt(view.tick) + k.ticksPerDay + (k.ticksPerStep + 1n) * (travel + D)) },
        });
      }
    }
  }
  out.push({ key: 'rest', utility: 100n + 25n * (9n - d) + 150n * fatigue, goal: null, op: null, route: 'window' });
  return out;
}

/** draw64("mind", C1([actorId, T, key])) under the active rules digest (phase1-rules-m2 §6.6). */
export function mindDraw(k: MindConstants, actorId: string, tick: string, key: string): bigint {
  return draw64(k.seed, k.rulesDigest, 'mind', canonicalize([actorId, tick, key]), tick, '0');
}

/**
 * The choice of phase1-rules-m2 §6.6: candidates ordered by (U descending,
 * draw ascending, key bytes ascending), the first one wins. The draw only
 * matters among candidates of the highest U, so it is computed only for them.
 */
export function choose(view: PerceptionView, k: MindConstants, candidates: readonly Candidate[]): Candidate {
  let best: Candidate[] = [];
  for (const cand of candidates) {
    const top = best[0];
    if (top === undefined || cand.utility > top.utility) best = [cand];
    else if (cand.utility === top.utility) best.push(cand);
  }
  let winner: { cand: Candidate; draw: bigint } | null = null;
  for (const cand of best) {
    const draw = best.length === 1 ? 0n : mindDraw(k, view.actorId, view.tick, cand.key);
    if (winner === null || draw < winner.draw || (draw === winner.draw && cand.key < winner.cand.key)) winner = { cand, draw };
  }
  if (winner === null) throw new InvariantError('no candidate (rest is always one)');
  return winner.cand;
}

/**
 * Cut a plan down to the structural limits of a principal's command
 * (phase1-rules-m2 §6.7 "上限への切り詰め"; profile v2 §6.4 step 1): while
 * cost(0) > k.tickBudget (min(tickBudget, mindBudget), phase2-rules-m1 §12),
 * rootCost > rootBudget or Σafter > maxSpanTicks, drop the last stage. May
 * return no stage at all.
 */
export function truncatePlan(plan: readonly Stage[], k: Pick<MindConstants, 'tickBudget' | 'rootBudget' | 'maxSpanTicks'>): Stage[] {
  let out = [...plan];
  while (out.length > 0 && (stageCost(out, 0) > k.tickBudget || rootCost(out) > k.rootBudget || spanOf(out) > k.maxSpanTicks)) out = out.slice(0, -1);
  return out;
}

/**
 * The Controller (phase1-rules-m2 §6.3–§6.7, phase1-rules-m3 §7): from a
 * perception view and the world's constants only — using the beliefs as
 * updated by what the NPC sees — decide to rest or build the plan of a mind
 * order. A market destination is reached by the whole-map path, the others by
 * the window path. The plan is cut down to the structural limits; a plan cut
 * down to nothing is a rest.
 */
export function decide(view: PerceptionView, k: MindConstants): Decision {
  const T = BigInt(view.tick);
  const { dist, parent } = searchWindow(view);
  const beliefs = beliefsAfter(view);
  // a carrier keeps its intent only while its committed sale is possible (phase1-rules-m4 §8b)
  const live = intentAtThinking(view);
  const intent = live !== null && committedSale(view, k, beliefs, live) !== null ? live : null;
  const winner = choose(view, k, candidatesOf(view, dist, k, beliefs, intent));
  const rest = (truncatedFrom: string | null): Decision => ({
    kind: 'rest',
    key: 'rest',
    utility: winner.utility,
    thinkAt: toIntString(T + k.restTicks),
    truncatedFrom,
    intent,
  });
  if (winner.goal === null || winner.op === null) return rest(null);
  const start = `${view.position.x},${view.position.y}`;
  let path: string[];
  if (winner.route === 'window') path = pathTo(parent, start, winner.goal);
  else {
    const [gx, gy] = winner.goal.split(',');
    if (gx === undefined || gy === undefined) throw new InvariantError('bad goal');
    path = mapPath(searchMap(view.map, view.position.x, view.position.y), gx, gy);
  }
  const moves = path.map((cell): Op => {
    const [x, y] = cell.split(',');
    if (x === undefined || y === undefined) throw new InvariantError('bad cell key');
    return { kind: 'MOVE', toX: x, toY: y };
  });
  // n <= S - 1: every move plus the act; n >= S: the first S moves only (think again on arrival)
  const ops: Op[] = BigInt(moves.length) <= k.maxStages - 1n ? [...moves, winner.op] : moves.slice(0, sliceLength(k.maxStages));
  const plan = truncatePlan(
    ops.map((op, i): Stage => ({ after: i === 0 ? '0' : toIntString(k.ticksPerStep), ops: [op] })),
    k,
  );
  if (plan.length === 0) return rest(winner.key);
  const span = spanOf(plan);
  return {
    kind: 'act',
    key: winner.key,
    utility: winner.utility,
    goal: winner.goal,
    path,
    plan,
    expiresTick: toIntString(T + 1n + span + k.ticksPerDay),
    thinkAt: toIntString(T + 1n),
    // a chosen trade whose order is created sets the intent (phase1-rules-m3 §7.5); a rest never does
    intent: winner.intent ?? intent,
  };
}

/** A stage count as an array length (maxStages is a validated small limit). */
function sliceLength(stages: bigint): number {
  let n = 0;
  for (let i = 0n; i < stages; i += 1n) n += 1;
  return n;
}

/**
 * The think phase of tick T (phase1-rules-m2 §6.1, phase1-rules-m3 §7.2):
 * every active person whose npc row says "internal", in actorId byte order,
 * whose mind.thinkAt <= T and who has no live mind order, perceives, updates
 * its beliefs (phase1-rules-m4 §8.2: what its last order taught, what the
 * boards in its window tell, then the markets in its window, written with x, y,
 * current prices, depths, seenAt = T),
 * and decides. Rest: thinkAt = T + restTicks. Otherwise a mind order
 * "m/T/actorId" with its plan, its first job "m/T/actorId/0" due at T + 1
 * (enqueueSeq issued here), and thinkAt = T + 1. The mind row keeps the intent
 * after thinking and lastOrder = the new order's id, or null.
 * Only control rows change: no delta, no executed entry, no tick budget.
 */
export function thinkPhase(draft: StateDraft, env: G2Env, T: bigint, rulesDigest: string, nextEnqueueSeq: () => string): void {
  const k = mindConstants(env, rulesDigest);
  const tStr = toIntString(T);
  for (const actor of draft.rows('actor')) {
    if (actor.kind !== 'person' || actor.status !== 'active') continue;
    const npc = draft.get('npc', actor.actorId);
    if (npc === undefined || npc.controller !== 'internal') continue;
    const mind: MindRow = must(draft.get('mind', actor.actorId), `the mind row of ${actor.actorId}`);
    if (BigInt(mind.thinkAt) > T) continue;
    if (draft.liveOrderCountOfIssuer(MIND_ISSUER, actor.actorId) > 0) continue;
    const view = perceive(draft, env, actor.actorId, T);
    // phase1-rules-m4 §8.2: what the last order taught, the boards in the window, then the markets in the window
    const before = new Map(view.beliefs.map((b) => [b.settlementId, canonicalize(b)]));
    for (const b of beliefsAfter(view)) {
      if (before.get(b.settlementId) === canonicalize(b)) continue;
      const belief: BeliefRow = {
        actorId: actor.actorId,
        settlementId: b.settlementId,
        x: b.x,
        y: b.y,
        prices: { ...b.prices },
        bidDepth: { ...b.bidDepth },
        askDepth: { ...b.askDepth },
        seenAt: b.seenAt,
      };
      draft.put('belief', [actor.actorId, b.settlementId], belief);
    }
    const decision = decide(view, k);
    let lastOrder: string | null = null;
    if (decision.kind === 'act') {
      const orderId = `m/${tStr}/${actor.actorId}`;
      lastOrder = orderId;
      const issuer = [MIND_ISSUER, actor.actorId] as const;
      const order: OrderRow = {
        orderId,
        issuer,
        actorId: actor.actorId,
        plan: decision.plan,
        pc: '0',
        stageCount: toIntString(BigInt(decision.plan.length)),
        status: 'pending',
        reason: null,
        expiresTick: decision.expiresTick,
        budgetUsed: '0',
        resultTick: null,
        deltaSeqs: [],
      };
      const job: JobRow = {
        jobId: `${orderId}/0`,
        kind: 'stage',
        orderId,
        stage: '0',
        issuer,
        dueTick: toIntString(firstDueTick(draft, actor.actorId, T + 1n)),
        enqueueSeq: nextEnqueueSeq(),
        status: 'pending',
        outcome: null,
      };
      draft.put('order', orderId, order);
      draft.put('job', job.jobId, job);
    }
    draft.put('mind', actor.actorId, { ...mind, thinkAt: decision.thinkAt, intent: decision.intent === null ? null : { ...decision.intent }, lastOrder });
  }
}
