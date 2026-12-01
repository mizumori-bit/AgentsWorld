import { canonicalize, divNonNeg, draw64, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
import { limitsOf } from '../params.ts';
import { rootCost, spanOf, stageCost } from '../r2/schema.ts';
import type { RowReader, StateDraft } from '../state.ts';
import type { G2Env, JobRow, MindRow, Op, OrderRow, Stage } from '../types.ts';
import { availableStock, dayOf, seasonOf } from './calendar.ts';

// The Controller of internally controlled NPCs (phase1-rules-m2 §5, §6).
//
// The Controller is split in two so that what an NPC may know is enforced by
// construction: `perceive` copies the perception view of §6.2 out of the state
// into a plain, frozen value, and `decide` — the Controller proper — receives
// nothing but that value and the world's constants (seed, active rules digest,
// a few Parameters). It has no handle on the state, so a row outside the view
// cannot influence its choice.

/** The issuer principal of every mind order (phase1-rules-m2 §5). */
export const MIND_ISSUER = 'sys/mind';

/** One cell of the sight window. */
export type ViewCell = { readonly x: string; readonly y: string; readonly terrain: string; readonly passable: boolean };
/** One site of the sight window, with its actual stock avail(T) (phase1-rules-m1 §5). */
export type ViewSite = { readonly x: string; readonly y: string; readonly kind: string; readonly avail: string };

/**
 * Everything an NPC perceives when it thinks at tick T (phase1-rules-m2 §6.2),
 * as plain strings: itself (holdings, vital, position, home, traits), the sight
 * window (cells with terrain and passability, sites with kind and avail(T),
 * settlement centres) and the calendar. Nothing else.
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
};

/** The world constants the Controller may use besides the view (not rows of the state). */
export type MindConstants = {
  readonly seed: string;
  /** The active rules digest (phase1-rules-m2 §6.6: the draw is keyed by it). */
  readonly rulesDigest: string;
  readonly sightRadius: bigint;
  readonly maxStages: bigint;
  /** The structural limits a plan is cut down to (phase1-rules-m2 §6.7, profile v2 §6.4 step 1). */
  readonly tickBudget: bigint;
  readonly rootBudget: bigint;
  readonly maxSpanTicks: bigint;
  readonly ticksPerStep: bigint;
  readonly ticksPerDay: bigint;
  readonly restTicks: bigint;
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
    tickBudget: limits.tickBudget,
    rootBudget: limits.rootBudget,
    maxSpanTicks: limits.maxSpanTicks,
    ticksPerStep: n.ticksPerStep,
    ticksPerDay: n.ticksPerDay,
    restTicks: n.restTicks,
  };
}

/**
 * Copy the perception view of `actorId` at tick T out of the state
 * (phase1-rules-m2 §6.2). Reads the actor's own balance, vital, body and npc
 * rows, the cell and site rows of the sight window (Chebyshev distance <=
 * sightRadius), the settlement rows (for the centres inside the window) and
 * nothing else.
 */
export function perceive(
  reader: RowReader & { rows(table: 'settlement'): readonly { readonly settlementId: string; readonly x: string; readonly y: string }[] },
  env: G2Env,
  actorId: string,
  T: bigint,
): PerceptionView {
  const n = g2Numbers(env.params);
  const day = dayOf(n, T);
  const body = must(reader.get('body', actorId), `the body of ${actorId}`);
  const vital = must(reader.get('vital', actorId), `the vital row of ${actorId}`);
  const npc = must(reader.get('npc', actorId), `the npc row of ${actorId}`);
  const qty = (resource: string): string => reader.get('balance', [actorId, resource])?.qty ?? '0';
  const px = BigInt(body.x);
  const py = BigInt(body.y);
  const R = n.sightRadius;
  const cells: ViewCell[] = [];
  const sites: ViewSite[] = [];
  for (let y = py - R; y <= py + R; y += 1n) {
    for (let x = px - R; x <= px + R; x += 1n) {
      if (x < 0n || y < 0n) continue; // no cell has a negative coordinate
      const key = `${x.toString()},${y.toString()}`;
      const cell = reader.get('cell', key);
      if (cell === undefined) continue;
      cells.push(Object.freeze({ x: cell.x, y: cell.y, terrain: cell.terrain ?? '', passable: cell.passable }));
      const site = reader.get('site', key);
      if (site !== undefined) sites.push(Object.freeze({ x: site.x, y: site.y, kind: site.kind, avail: toIntString(availableStock(n, site, day)) }));
    }
  }
  const centres: { x: string; y: string }[] = [];
  for (const s of reader.rows('settlement')) {
    const dx = BigInt(s.x) - px;
    const dy = BigInt(s.y) - py;
    if ((dx < 0n ? -dx : dx) <= R && (dy < 0n ? -dy : dy) <= R) centres.push(Object.freeze({ x: s.x, y: s.y }));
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
  });
}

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

/** One candidate of phase1-rules-m2 §6.5. */
export type Candidate = { readonly key: string; readonly utility: bigint; readonly goal: string | null; readonly op: Op | null };

/** Every candidate of the view with its utility (phase1-rules-m2 §6.5), in no particular order. */
export function candidatesOf(view: PerceptionView, dist: ReadonlyMap<string, bigint>): Candidate[] {
  const { F, W } = desiresOf(view);
  const wood = BigInt(view.holdings.wood);
  const ore = BigInt(view.holdings.ore);
  const tools = BigInt(view.holdings.tools);
  const fatigue = BigInt(view.vital.fatigue);
  const c = BigInt(view.traits.caution);
  const d = BigInt(view.traits.diligence);
  const half = divNonNeg(W, 2n);
  const out: Candidate[] = [];
  for (const s of view.sites) {
    const key = `${s.x},${s.y}`;
    const steps = dist.get(key);
    if (steps === undefined || BigInt(s.avail) < 1n) continue;
    const work: Op = { kind: 'WORK', site: key };
    if (s.kind === 'field') out.push({ key: `harvest:${key}`, utility: F + half + 10n * d - 15n * steps, goal: key, op: work });
    else if (s.kind === 'woodlot') {
      const Nw = tools === 0n && wood < 2n ? 400n : 0n;
      out.push({ key: `chop:${key}`, utility: Nw + half + 10n * d - 15n * steps, goal: key, op: work });
    } else if (s.kind === 'mine') {
      const No = tools === 0n && ore < 1n ? 400n : 0n;
      out.push({ key: `mine:${key}`, utility: No + half + 10n * d - 15n * steps - 10n * c, goal: key, op: work });
    }
  }
  if (tools === 0n && wood >= 2n && ore >= 1n) {
    for (const centre of view.centres) {
      const key = `${centre.x},${centre.y}`;
      const steps = dist.get(key);
      if (steps === undefined) continue;
      out.push({ key: `craft:${key}`, utility: 900n - 15n * steps, goal: key, op: { kind: 'CRAFT', recipe: 'tools' } });
    }
  }
  out.push({ key: 'rest', utility: 100n + 25n * (9n - d) + 150n * fatigue, goal: null, op: null });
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
 * cost(0) > tickBudget, rootCost > rootBudget or Σafter > maxSpanTicks, drop
 * the last stage. May return no stage at all.
 */
export function truncatePlan(plan: readonly Stage[], k: Pick<MindConstants, 'tickBudget' | 'rootBudget' | 'maxSpanTicks'>): Stage[] {
  let out = [...plan];
  while (out.length > 0 && (stageCost(out, 0) > k.tickBudget || rootCost(out) > k.rootBudget || spanOf(out) > k.maxSpanTicks)) out = out.slice(0, -1);
  return out;
}

/**
 * The Controller (phase1-rules-m2 §6.3–§6.7): from a perception view and the
 * world's constants only, decide to rest or build the plan of a mind order.
 * The plan is cut down to the structural limits; a plan cut down to nothing is
 * a rest.
 */
export function decide(view: PerceptionView, k: MindConstants): Decision {
  const T = BigInt(view.tick);
  const { dist, parent } = searchWindow(view);
  const winner = choose(view, k, candidatesOf(view, dist));
  const rest = (truncatedFrom: string | null): Decision => ({
    kind: 'rest',
    key: 'rest',
    utility: winner.utility,
    thinkAt: toIntString(T + k.restTicks),
    truncatedFrom,
  });
  if (winner.goal === null || winner.op === null) return rest(null);
  const start = `${view.position.x},${view.position.y}`;
  const path = pathTo(parent, start, winner.goal);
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
  };
}

/** A stage count as an array length (maxStages is a validated small limit). */
function sliceLength(stages: bigint): number {
  let n = 0;
  for (let i = 0n; i < stages; i += 1n) n += 1;
  return n;
}

/**
 * The think phase of tick T (phase1-rules-m2 §6.1): every active person whose
 * npc row says "internal", in actorId byte order, whose mind.thinkAt <= T and
 * who has no live mind order, perceives and decides. Rest: thinkAt = T +
 * restTicks. Otherwise a mind order "m/T/actorId" with its plan, its first job
 * "m/T/actorId/0" due at T + 1 (enqueueSeq issued here), and thinkAt = T + 1.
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
    const decision = decide(perceive(draft, env, actor.actorId, T), k);
    if (decision.kind === 'act') {
      const orderId = `m/${tStr}/${actor.actorId}`;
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
        dueTick: toIntString(T + 1n),
        enqueueSeq: nextEnqueueSeq(),
        status: 'pending',
        outcome: null,
      };
      draft.put('order', orderId, order);
      draft.put('job', job.jobId, job);
    }
    draft.put('mind', actor.actorId, { ...mind, thinkAt: decision.thinkAt });
  }
}
