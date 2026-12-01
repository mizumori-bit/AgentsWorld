// The resource ledger of phase1-rules-m1 §3.6 as a property: at every commit of
// random g2 histories (WORK / CRAFT / TRANSFER / MOVE / cancels / re-sends / rule
// switches and ticks across day boundaries and seasons) and for every resource,
//   Σ balance.qty = genesis + sources.craft + sources.harvest − sinks.craft − sinks.eat − sinks.wear.
// Besides: no negative balance, no site above its cap, toolWear < toolLife,
// hunger <= hungerMax, every delta conserves on its own, the daily job runs exactly
// at day starts and first, the derived indexes and the hash tree follow the rows,
// and no transition alters a state it was given.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { accept, applyCommit, dayOf, g2Numbers, genesis, isDayStart, makeWorldEnv, rootCost, stageCost, testRegistry, tick } from '../src/index.ts';
import type { CommitBundle, G2Params, WorldEnv, WorldState } from '../src/index.ts';
import { g2With } from './g2-helpers.ts';
import { G2_SMALL_SEEDS, driveG2, g2ScenarioArb } from './g2-history.ts';
import type { G2Step } from './g2-history.ts';
import { expectIndexesMatchRows, expectRootsConsistent, indepC1, snapshotOf } from './helpers.ts';
import { fcParams } from './history.ts';

const RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood'];
const TRADED_R = ['grain', 'ore', 'tools', 'wood'] as const;
const INT = /^(0|[1-9][0-9]*)$/;

type Intent = { resource: string; from: string; to: string; untilTick: string } | null;

/** The published depth of a market (phase1-rules-m3 §4), worked out here from the balances and the asks. */
function depthOf(state: WorldState, settlementId: string, bidPerMille: bigint): { bidDepth: Record<string, string>; askDepth: Record<string, string> } {
  const qty = (r: string): bigint => BigInt(state.get('balance', [settlementId, r])?.qty ?? '0');
  const prices = state.get('market', settlementId)!.prices as Record<string, string>;
  const bidDepth: Record<string, string> = {};
  const askDepth: Record<string, string> = {};
  for (const r of TRADED_R) {
    const scaled = BigInt(prices[r]!) * bidPerMille / 1000n;
    const bid = scaled < 1n ? 1n : scaled;
    bidDepth[r] = (qty('coin') / bid).toString();
    askDepth[r] = qty(r).toString();
  }
  return { bidDepth, askDepth };
}

/** Steps between two cells over the passable cells of the whole map (4 neighbours), or null; worked out here. */
function stepsBetween(state: WorldState, from: readonly [string, string], to: readonly [string, string]): bigint | null {
  const passable = new Set(state.rows('cell').filter((c) => c.passable).map((c) => `${c.x},${c.y}`));
  const goal = `${to[0]},${to[1]}`;
  const seen = new Map<string, bigint>([[`${from[0]},${from[1]}`, 0n]]);
  const queue: string[] = [`${from[0]},${from[1]}`];
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head]!;
    const d = seen.get(at)!;
    if (at === goal) return d;
    const [x, y] = at.split(',').map(Number) as [number, number];
    for (const [nx, ny] of [[x + 1, y], [x, y + 1], [x - 1, y], [x, y - 1]] as const) {
      const key = `${String(nx)},${String(ny)}`;
      if (!passable.has(key) || seen.has(key)) continue;
      seen.set(key, d + 1n);
      queue.push(key);
    }
  }
  return null;
}

/**
 * The market op an order of `actorId` failed with MARKET_EMPTY (phase1-rules-m3 §7.2), worked out here:
 * the side and resource of the plan's last op and the settlement whose centre is the plan's final position
 * (the last MOVE's target, or where the actor stands when the plan has none).
 */
function failedMarketOp(state: WorldState, orderId: string | null): { side: string; resource: string; settlementId: string } | null {
  if (orderId === null || state.get('order', orderId)?.reason !== 'MARKET_EMPTY') return null;
  return marketOpOf(state, orderId);
}

/** The market op a mind order's plan ends with and the settlement it would run at (whatever its outcome). */
function marketOpOf(state: WorldState, orderId: string): { side: string; resource: string; settlementId: string } | null {
  const order = state.get('order', orderId)!;
  const body = state.get('body', order.actorId)!;
  let at: [string, string] = [body.x, body.y];
  const ops = order.plan!.flatMap((st) => st.ops) as { kind: string; toX?: string; toY?: string; resource?: string }[];
  for (const op of ops) if (op.kind === 'MOVE') at = [op.toX!, op.toY!];
  const last = ops.at(-1)!;
  const settlementId = settlementAt(state, at[0], at[1]);
  if ((last.kind !== 'SELL' && last.kind !== 'BUY') || settlementId === null) return null;
  return { side: last.kind, resource: last.resource!, settlementId };
}

/** The settlement whose centre is at (x, y), if any. */
function settlementAt(state: WorldState, x: string, y: string): string | null {
  return state.rows('settlement').find((s) => s.x === x && s.y === y)?.settlementId ?? null;
}

function totals(state: WorldState): Map<string, bigint> {
  const out = new Map<string, bigint>(RESOURCES.map((r) => [r, 0n]));
  for (const b of state.rows('balance')) {
    expect(b.qty, `balance ${b.actorId}/${b.resource}`).toMatch(INT);
    out.set(b.resource, (out.get(b.resource) ?? 0n) + BigInt(b.qty));
  }
  return out;
}

/** The invariants that must hold after every commit. */
function checkState(state: WorldState, params: G2Params, genesisTotals: ReadonlyMap<string, bigint>): void {
  const n = g2Numbers(params);
  const sums = totals(state);
  expect(state.size('ledger')).toBe(5);
  for (const l of state.rows('ledger')) {
    for (const v of [l.genesis, l.sources.craft, l.sources.harvest, l.sinks.craft, l.sinks.eat, l.sinks.wear]) expect(v).toMatch(INT);
    expect(BigInt(l.genesis), `genesis of ${l.resource} never changes`).toBe(genesisTotals.get(l.resource));
    const expected = BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear);
    expect(sums.get(l.resource), `Σ ${l.resource}`).toBe(expected);
    // only the documented reasons move each resource
    if (l.resource !== 'grain') expect(l.sinks.eat).toBe('0');
    if (l.resource !== 'tools') expect([l.sinks.wear, l.sources.craft]).toEqual(['0', '0']);
    if (l.resource !== 'wood' && l.resource !== 'ore') expect(l.sinks.craft).toBe('0');
    if (l.resource === 'coin' || l.resource === 'tools') expect(l.sources.harvest).toBe('0');
  }
  const today = dayOf(n, BigInt(state.head().tick));
  for (const s of state.rows('site')) {
    const stock = BigInt(s.stock);
    expect(s.stock).toMatch(INT);
    expect(BigInt(s.asOfDay) <= today).toBe(true);
    if (s.kind === 'field') expect(stock <= n.fieldCap, `field ${s.x},${s.y} above its cap`).toBe(true);
    else if (s.kind === 'woodlot') expect(stock <= n.timberCap, `woodlot ${s.x},${s.y} above its cap`).toBe(true);
    else expect(stock <= n.oreMin + n.oreSpan - 1n, `mine ${s.x},${s.y} above its genesis maximum`).toBe(true);
  }
  for (const v of state.rows('vital')) {
    expect(BigInt(v.toolWear) < n.toolLife, `toolWear of ${v.actorId}`).toBe(true);
    expect(BigInt(v.hunger) <= n.hungerMax, `hunger of ${v.actorId}`).toBe(true);
    expect(v.fatigue).toMatch(INT);
  }
  // mind orders (phase1-rules-m2 §5, §9): only internal NPCs have them, at most one live each
  const liveMind = new Map<string, number>();
  for (const o of state.rows('order')) {
    if (o.issuer[0] !== 'sys/mind') continue;
    expect(o.issuer[1]).toBe(o.actorId);
    expect(state.get('npc', o.actorId)?.controller, `mind order ${o.orderId} of an external body`).toBe('internal');
    expect(o.orderId).toMatch(new RegExp(`^m/(0|[1-9][0-9]*)/${o.actorId}$`));
    expect(o.plan?.length).toBe(Number(o.stageCount));
    // cut down to the structural limits of a command (phase1-rules-m2 §6.7)
    expect(stageCost(o.plan!, 0) <= BigInt(params.limits.tickBudget)).toBe(true);
    expect(rootCost(o.plan!) <= BigInt(params.limits.rootBudget)).toBe(true);
    expect(o.plan!.reduce((sum, st) => sum + BigInt(st.after), 0n) <= BigInt(params.limits.maxSpanTicks)).toBe(true);
    if (o.status === 'pending' || o.status === 'waiting') liveMind.set(o.actorId, (liveMind.get(o.actorId) ?? 0) + 1);
  }
  for (const [actor, count] of liveMind) expect(count, `live mind orders of ${actor}`).toBe(1);
  for (const [actor, count] of liveMind) expect(state.liveOrderCountOfIssuer('sys/mind', actor)).toBe(count);
  for (const m of state.rows('mind')) {
    expect(state.get('npc', m.actorId)?.controller).toBe('internal');
    // the trade intent (phase1-rules-m3 §7.5): null or a resource carried between two settlements
    const intent = m.intent;
    if (intent === null) continue;
    expect(Object.keys(intent).sort()).toEqual(['from', 'resource', 'to', 'untilTick']);
    expect(TRADED_R).toContain(intent.resource);
    expect(state.get('settlement', intent.from)).toBeDefined();
    expect(state.get('settlement', intent.to)).toBeDefined();
    expect(intent.from).not.toBe(intent.to);
    expect(intent.untilTick).toMatch(INT);
  }
  // markets (phase1-rules-m3 §10): prices within [priceMin, priceMax]; a market's stock and coin are balances (never negative)
  const now = BigInt(state.head().tick);
  for (const m of state.rows('market')) {
    for (const r of ['grain', 'ore', 'tools', 'wood'] as const) {
      const price = BigInt(m.prices[r]);
      expect(price >= n.priceMin && price <= n.priceMax, `price of ${r} at ${m.settlementId}`).toBe(true);
    }
    for (const r of ['coin', 'grain', 'ore', 'tools', 'wood']) expect(state.get('balance', [m.settlementId, r])?.qty).toMatch(INT);
  }
  // beliefs: only internal NPCs hold them, about real settlements, seen no later than now
  for (const b of state.rows('belief')) {
    expect(state.get('npc', b.actorId)?.controller).toBe('internal');
    expect(state.get('settlement', b.settlementId)).toMatchObject({ x: b.x, y: b.y });
    expect(BigInt(b.seenAt) <= now, `belief of ${b.actorId} about ${b.settlementId}`).toBe(true);
  }
}

/** Every delta conserves by itself: per resource, the change of Σ balances equals the change of sources − sinks. */
function checkDelta(delta: CommitBundle['deltas'][number]): void {
  const move = new Map<string, bigint>();
  const add = (r: string, by: bigint): void => {
    move.set(r, (move.get(r) ?? 0n) + by);
  };
  for (const ch of delta.changes) {
    const before = ch.before as Record<string, any> | null;
    const after = ch.after as Record<string, any> | null;
    if (ch.table === 'balance') add(String(after?.['resource'] ?? before?.['resource']), BigInt(after?.['qty'] ?? '0') - BigInt(before?.['qty'] ?? '0'));
    if (ch.table === 'ledger') {
      const net = (l: Record<string, any> | null): bigint =>
        l === null ? 0n : BigInt(l['sources']['craft']) + BigInt(l['sources']['harvest']) - BigInt(l['sinks']['craft']) - BigInt(l['sinks']['eat']) - BigInt(l['sinks']['wear']);
      add(String(after?.['resource']), -(net(after) - net(before)));
    }
  }
  for (const [r, v] of move) expect(v, `delta ${delta.deltaSeq} moves ${r} out of thin air`).toBe(0n);
}

function checkTick(step: Extract<G2Step, { kind: 'tick' }>, env: WorldEnv): void {
  const params = env.params as G2Params;
  const n = g2Numbers(params);
  const commit = step.commit;
  const T = BigInt(commit.record.tickAfter);
  const sys = commit.record.executed.filter((e) => e.jobId.startsWith('sys/'));
  if (isDayStart(n, T)) {
    // exactly one daily job, first, with the first delta of the tick
    expect(sys).toHaveLength(1);
    const first = commit.record.executed[0]!;
    expect(first).toEqual({ jobId: `sys/day/${dayOf(n, T).toString()}`, outcome: 'ok', reason: null, deltaSeq: commit.deltas[0]!.deltaSeq });
    expect(commit.deltas[0]).toMatchObject({ execIndex: '0', class: 'V', ops: [], rng: [], cause: { jobId: first.jobId, orderId: null, stage: null } });
    // who ate: every active person that held grain at the start of the tick
    let eaters = 0n;
    for (const a of step.before.rows('actor')) {
      if (a.kind === 'person' && a.status === 'active' && BigInt(step.before.get('balance', [a.actorId, 'grain'])?.qty ?? '0') >= 1n) eaters += 1n;
    }
    const eat = (s: WorldState): bigint => BigInt(s.get('ledger', 'grain')!.sinks.eat);
    const sysLedger = commit.deltas[0]!.changes.find((ch) => ch.table === 'ledger');
    const eatenBySystem = sysLedger === undefined ? 0n : BigInt((sysLedger.after as any).sinks.eat) - BigInt((sysLedger.before as any).sinks.eat);
    expect(eatenBySystem).toBe(eaters);
    expect(eat(step.after) - eat(step.before)).toBe(eaters); // no order eats
  } else {
    expect(sys).toEqual([]);
  }
  // prices change only in the daily job's delta (phase1-rules-m3 §6), never in an order's delta or in control
  commit.deltas.forEach((d) => {
    if (d.cause.orderId !== null) for (const ch of d.changes) expect(ch.table, `market row changed by ${d.cause.jobId}`).not.toBe('market');
  });
  expect(commit.record.control.some((ch) => ch.table === 'market')).toBe(false);
  // beliefs change only for NPCs that thought in this tick: about markets in their window, to what is there now,
  // or (§7.2 失敗からの学習) about the market their last order failed MARKET_EMPTY at, one depth set to "0"
  const thinkers = new Set(commit.record.control.filter((ch) => ch.table === 'mind').map((ch) => ch.key as string));
  const lastFailureOf = (actorId: string): ReturnType<typeof failedMarketOp> =>
    failedMarketOp(step.after, ((step.before.get('mind', actorId)?.lastOrder ?? null)));
  const reach = (a: string, b: string): bigint => (BigInt(a) > BigInt(b) ? BigInt(a) - BigInt(b) : BigInt(b) - BigInt(a));
  const inWindow = (actorId: string, settlementId: string): boolean => {
    const body = step.after.get('body', actorId)!;
    const centre = step.after.get('settlement', settlementId)!;
    return reach(centre.x, body.x) <= n.sightRadius && reach(centre.y, body.y) <= n.sightRadius;
  };
  for (const ch of commit.record.control) {
    if (ch.table !== 'belief') continue;
    const [actorId, settlementId] = ch.key as [string, string];
    expect(thinkers.has(actorId), `${actorId} updated a belief without thinking`).toBe(true);
    expect(ch.after).not.toBeNull();
    const after = ch.after as { x: string; y: string; prices: object; bidDepth: Record<string, string>; askDepth: Record<string, string>; seenAt: string };
    if (after.seenAt !== T.toString()) {
      // learnt from a failed order, out of sight: only that depth, to "0"; seenAt kept
      const failure = lastFailureOf(actorId);
      expect(failure, `${actorId} changed a belief about ${settlementId} without seeing it or failing there`).not.toBeNull();
      expect(failure!.settlementId).toBe(settlementId);
      expect(inWindow(actorId, settlementId)).toBe(false);
      const before = ch.before as typeof after;
      const side = failure!.side === 'SELL' ? 'bidDepth' : 'askDepth';
      expect(after).toEqual({ ...before, [side]: { ...before[side], [failure!.resource]: '0' } });
      continue;
    }
    expect(after.prices).toEqual(step.after.get('market', settlementId)!.prices);
    // and the depth the market publishes after this tick's jobs (§4, §7.2)
    const depth = depthOf(step.after, settlementId, n.bidPerMille);
    expect(after.bidDepth).toEqual(depth.bidDepth);
    expect(after.askDepth).toEqual(depth.askDepth);
    expect(inWindow(actorId, settlementId), `${actorId} saw ${settlementId} from outside its window`).toBe(true);
  }
  // §7.2 失敗からの学習, per thinker: lastOrder names the order made at this think (or is null); a MARKET_EMPTY
  // failure of the previous one is remembered (depth "0", seenAt kept) unless the market is in sight, and the
  // same failing market op is not built again from a view in which that market is out of sight
  for (const actorId of thinkers) {
    const mindAfter = step.after.get('mind', actorId)!;
    const created = commit.record.control.some((ch) => ch.table === 'order' && ch.before === null && ch.key === `m/${T.toString()}/${actorId}`);
    expect(mindAfter.lastOrder).toBe(created ? `m/${T.toString()}/${actorId}` : null);
    const failure = lastFailureOf(actorId);
    if (failure === null) continue;
    const belief = step.after.get('belief', [actorId, failure.settlementId]);
    if (belief === undefined || inWindow(actorId, failure.settlementId)) continue;
    const side = failure.side === 'SELL' ? 'bidDepth' : 'askDepth';
    expect((belief[side] as Record<string, string>)[failure.resource], `${actorId} forgot that ${failure.settlementId} could not take its order`).toBe('0');
    expect(belief.seenAt).toBe(step.before.get('belief', [actorId, failure.settlementId])!.seenAt);
    if (!created) continue;
    const again = marketOpOf(step.after, `m/${T.toString()}/${actorId}`);
    expect(
      again !== null && again.side === failure.side && again.resource === failure.resource && again.settlementId === failure.settlementId,
      `${actorId} rebuilt the market order that failed, with ${failure.settlementId} out of sight`,
    ).toBe(false);
  }
  // the think phase (phase1-rules-m2 §6.1, §6.7): new mind orders are m/T/actor with a first job due T + 1;
  // an NPC whose mind order ended in this tick thinks again in this tick (its mind row changes)
  const mindRows = new Map(commit.record.control.filter((ch) => ch.table === 'mind').map((ch) => [ch.key as string, ch]));
  for (const ch of commit.record.control) {
    if (ch.table !== 'order' || ch.before !== null) continue;
    const order = ch.after as any;
    expect(order.orderId).toBe(`m/${commit.record.tickAfter}/${order.actorId as string}`);
    expect(step.after.get('job', `${order.orderId as string}/0`)?.dueTick).toBe((T + 1n).toString());
    expect((mindRows.get(order.actorId)?.after as any)?.thinkAt).toBe((T + 1n).toString());
  }
  for (const e of commit.record.executed) {
    if (!e.jobId.startsWith('m/')) continue;
    const order = step.after.get('order', e.jobId.slice(0, e.jobId.lastIndexOf('/')))!;
    if (order.status === 'pending' || order.status === 'waiting') continue;
    const mind = mindRows.get(order.actorId);
    expect(mind, `${order.actorId} thinks again after its order ended at ${commit.record.tickAfter}`).toBeDefined();
    expect(BigInt((mind!.after as any).thinkAt) > T).toBe(true);
  }
  // the trade intent (§7.5): it is set only by a trade choice whose mind order is created, buying its
  // resource at its "from" (unless cut down to moves), until T + ticksPerDay + ticksPerStep·(travel + D);
  // never while another is live; it is dropped only when nothing of it is held or it is past untilTick,
  // and it is kept otherwise
  const holds = (actorId: string, r: string): bigint => BigInt(step.after.get('balance', [actorId, r])?.qty ?? '0');
  for (const [actorId, ch] of mindRows) {
    const was = ((ch.before as any)?.intent ?? null) as Intent;
    const now = ((ch.after as any)?.intent ?? null) as Intent;
    const stale = was === null || holds(actorId, was.resource) === 0n || T > BigInt(was.untilTick);
    if (now !== null && indepC1(now) !== indepC1(was)) {
      const order = step.after.get('order', `m/${T.toString()}/${actorId}`);
      expect(order, `${actorId} took up an intent without a trade choice`).toBeDefined();
      const fromCentre = step.after.get('settlement', now.from)!;
      const toCentre = step.after.get('settlement', now.to)!;
      const here = step.after.get('body', actorId)!;
      const travel = stepsBetween(step.after, [here.x, here.y], [fromCentre.x, fromCentre.y]);
      const D = stepsBetween(step.after, [fromCentre.x, fromCentre.y], [toCentre.x, toCentre.y]);
      expect(travel !== null && D !== null).toBe(true);
      expect(now.untilTick).toBe((T + n.ticksPerDay + n.ticksPerStep * (travel! + D!)).toString());
      const last = order!.plan!.at(-1)!.ops[0] as { kind: string; resource?: string };
      if (last.kind !== 'MOVE') {
        expect(last).toMatchObject({ kind: 'BUY', resource: now.resource });
        const moves = order!.plan!.map((st) => st.ops[0] as { kind: string; toX?: string; toY?: string }).filter((op) => op.kind === 'MOVE');
        const body = step.after.get('body', actorId)!;
        const goal = moves.length === 0 ? [body.x, body.y] : [moves.at(-1)!.toX!, moves.at(-1)!.toY!];
        expect(settlementAt(step.after, goal[0]!, goal[1]!)).toBe(now.from);
      }
      expect(was !== null && !stale, `${actorId} took up a second cargo while one was live`).toBe(false);
    } else if (now === null && was !== null) {
      expect(stale, `${actorId} dropped a live intent`).toBe(true);
    } else if (now !== null) {
      expect(stale, `${actorId} kept an intent past its end`).toBe(false);
    }
  }
  for (const ch of commit.record.control) {
    if (ch.table === 'mind' && ch.before === null) expect([(ch.after as any).intent, (ch.after as any).lastOrder]).toEqual([null, null]);
  }
  // a mind order never sells the resource of the actor's intent at a market other than its "to"
  for (const d of commit.deltas) {
    if (d.cause.orderId === null || !d.cause.orderId.startsWith('m/')) continue;
    for (const op of d.ops) {
      if (op.kind !== 'SELL') continue;
      const order = step.after.get('order', d.cause.orderId)!;
      const intent = (step.before.get('mind', order.actorId)?.intent ?? null);
      if (intent === null || intent.resource !== op.resource) continue;
      const body = step.after.get('body', order.actorId)!;
      expect(settlementAt(step.after, body.x, body.y), `${order.actorId} sold carried ${op.resource} away from ${intent.to}`).toBe(intent.to);
    }
  }
  // order jobs never carry a null cause; deltas are numbered consecutively
  commit.deltas.forEach((d, i) => {
    expect(d.tick).toBe(commit.record.tickAfter);
    if (i > 0 || !isDayStart(n, T)) expect(d.cause.orderId).not.toBeNull();
    if (i > 0) expect(BigInt(d.deltaSeq)).toBe(BigInt(commit.deltas[i - 1]!.deltaSeq) + 1n);
    checkDelta(d);
  });
}

describe('phase1-rules-m1 §3.6: the resource ledger balances at every commit of random g2 histories', () => {
  it('property: Σ balances = genesis + sources − sinks per resource; no negative balance; caps, wear and hunger bounds; indexes and roots', () => {
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        let genesisTotals: Map<string, bigint> | null = null;
        const result = driveG2(scenario, (step, env) => {
          genesisTotals ??= totals(step.before);
          if (step.kind === 'tick') checkTick(step, env);
          else if (step.commit !== null) for (const d of step.commit.deltas) checkDelta(d);
          if (step.kind !== 'tick' && step.commit !== null) expect(step.commit.stateChanges).toEqual([]); // acceptance / switching never touch state rows
          checkState(step.after, scenario.params, genesisTotals);
          if (step.after !== step.before) {
            expect(step.after.recomputeRoots()).toEqual({ stateRoot: step.after.stateRoot, controlRoot: step.after.controlRoot });
            expectIndexesMatchRows(step.after, ['pC']);
          }
          step.before.assertIndexesConsistent();
        });
        checkState(result.state, scenario.params, totals(result.genesisState));
        expectRootsConsistent(result.state);
      }),
      fcParams(80),
    );
  }, 240_000);

  it('property: no transition (accept, tick, switchRules, applyCommit) alters a g2 state it was given; histories are deterministic', () => {
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        const kept: { state: WorldState; snapshot: string }[] = [];
        const result = driveG2(scenario, (step) => {
          if (step.commit !== null) kept.push({ state: step.before, snapshot: snapshotOf(step.before) });
        });
        let replayed = genesis(makeWorldEnv(scenario.seed, scenario.params)).state;
        for (const bundle of result.commits.slice(1)) {
          const snapshot = snapshotOf(replayed);
          const next = applyCommit(replayed, bundle);
          expect(snapshotOf(replayed)).toBe(snapshot);
          expect([next.stateRoot, next.controlRoot, next.logHead]).toEqual([bundle.record.stateRoot, bundle.record.controlRoot, bundle.hash]);
          replayed = next;
        }
        expect(indepC1(replayed.dump())).toBe(indepC1(result.state.dump()));
        for (const { state, snapshot } of kept) {
          expect(snapshotOf(state)).toBe(snapshot);
          state.assertIndexesConsistent();
        }
        const again = driveG2(JSON.parse(JSON.stringify(scenario)) as typeof scenario);
        expect(again.commits.map((c) => c.hash)).toEqual(result.commits.map((c) => c.hash));
      }),
      fcParams(40),
    );
  }, 240_000);

  it('the generator reaches the interesting outcomes (guards against a vacuous property)', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(g2ScenarioArb, (scenario) => {
        driveG2(scenario, (step) => {
          if (step.kind !== 'tick') {
            seen.add(`${step.kind}:${step.code}`);
            return;
          }
          for (const e of step.commit.record.executed) seen.add(e.jobId.startsWith('sys/') ? 'exec:sys' : `exec:${e.outcome}:${e.reason ?? '-'}`);
          const l = (s: WorldState, r: string): Record<string, any> => s.get('ledger', r)! as Record<string, any>;
          if (l(step.after, 'grain')['sources']['harvest'] !== l(step.before, 'grain')['sources']['harvest']) seen.add('harvest:grain');
          if (l(step.after, 'wood')['sources']['harvest'] !== l(step.before, 'wood')['sources']['harvest']) seen.add('harvest:wood');
          if (l(step.after, 'ore')['sources']['harvest'] !== l(step.before, 'ore')['sources']['harvest']) seen.add('harvest:ore');
          if (l(step.after, 'tools')['sources']['craft'] !== l(step.before, 'tools')['sources']['craft']) seen.add('craft');
          if (l(step.after, 'tools')['sinks']['wear'] !== l(step.before, 'tools')['sinks']['wear']) seen.add('tool-broke');
          if (step.after.rows('vital').some((v) => v.hunger !== '0')) seen.add('hungry');
          for (const ch of step.commit.record.control) {
            if (ch.table === 'order' && ch.before === null && (ch.after as any).issuer[0] === 'sys/mind') seen.add('mind-order');
            if (ch.table === 'mind' && ch.before !== null && ch.after !== null) {
              const created = step.commit.record.control.some((o) => o.table === 'order' && o.before === null && (o.after as any).actorId === (ch.after as any).actorId);
              if (!created) seen.add('mind-rest');
            }
          }
          for (const e of step.commit.record.executed) if (e.jobId.startsWith('m/')) seen.add(`mind-exec:${e.outcome}:${e.reason ?? '-'}`);
          for (const d of step.commit.deltas) for (const op of d.ops) if (op.kind === 'SELL' || op.kind === 'BUY') seen.add(`${d.cause.orderId?.startsWith('m/') === true ? 'mind' : 'principal'}:${op.kind}`);
          if (step.commit.deltas.some((d) => d.changes.some((ch) => ch.table === 'market'))) seen.add('price-moved');
          if (step.commit.record.control.some((ch) => ch.table === 'belief' && ch.before === null)) seen.add('belief-created');
          for (const d of step.commit.deltas) {
            for (const ch of d.changes) {
              if (ch.table !== 'site' || ch.before === null || ch.after === null) continue;
              const grew = BigInt((ch.after as any).asOfDay) > BigInt((ch.before as any).asOfDay);
              if (grew) seen.add('settled-later-day');
            }
            if (d.cause.orderId === null && d.changes.length === 0) seen.add('empty-daily-delta');
          }
        });
      }),
      { numRuns: 150, seed: 20261201 },
    );
    for (const outcome of [
      'accept:ACCEPTED',
      'accept:INVALID_DECLARATION',
      'accept:NOT_AVAILABLE',
      'accept:DUPLICATE',
      'rules:RULES_SWITCHED',
      'rules:UNSUPPORTED_VERSION',
      'exec:sys',
      'exec:ok:-',
      'exec:failed:DEPLETED',
      'exec:failed:INSUFFICIENT',
      'exec:failed:NOT_AVAILABLE',
      'exec:cancelled:-',
      'harvest:grain',
      'harvest:wood',
      'harvest:ore',
      'craft',
      'tool-broke',
      'hungry',
      'settled-later-day',
      'empty-daily-delta',
      'mind-order',
      'mind-rest',
      'mind-exec:ok:-',
      'principal:SELL',
      'principal:BUY',
      'mind:SELL',
      'mind:BUY',
      'exec:failed:MARKET_EMPTY',
      'price-moved',
    ]) {
      expect(seen, `generator never produced ${outcome}`).toContain(outcome);
    }
  }, 240_000);
});

describe('phase1-rules-m3 §7.2: learning from a failed market order, checked at every commit', () => {
  it('the g2-belief world plus a sale by pA after tick 11 (g2-market-learn): n/0/1 fails once out of sight, learns, and every check holds', () => {
    const scenario = JSON.parse(readFileSync(new URL('../../../fixtures/scenarios/g2-belief.json', import.meta.url), 'utf8')) as { seed: string; params: G2Params };
    const env = makeWorldEnv(scenario.seed, scenario.params, testRegistry());
    let state = genesis(env).state;
    const genesisTotals = totals(state);
    let learnt = 0;
    let failed = 0;
    for (let T = 1; T <= 30; T++) {
      if (T === 12) {
        const command = { schema: 'command-v1', key: 'extra', actor: 'n/0/0', expiresTick: '60', plan: [{ after: '0', ops: [{ kind: 'SELL', resource: 'grain', qty: '2' }] }] };
        const accepted = accept(state, env, 'pA', JSON.stringify(command));
        if (accepted.code !== 'ACCEPTED') throw new Error(`the extra sale was not accepted: ${accepted.code}`);
        state = accepted.state;
      }
      const result = tick(state, env);
      checkTick({ kind: 'tick', code: 'TICKED', before: state, after: result.state, commit: result.commit }, env);
      checkState(result.state, scenario.params, genesisTotals);
      for (const ch of result.commit.record.control) if (ch.table === 'belief' && (ch.after as { seenAt: string }).seenAt !== String(T)) learnt += 1;
      for (const e of result.commit.record.executed) if (e.jobId.startsWith('m/') && e.reason === 'MARKET_EMPTY') failed += 1;
      state = result.state;
    }
    expect([failed, learnt]).toEqual([1, 1]);
  });
});

describe('phase1-rules-m3 §7.5: trade intents, checked at every commit of worlds where carrying pays', () => {
  it('a dear market for wood at s/1 seen from both settlements: intents are taken up, dropped and delivered; the checks hold throughout', () => {
    // the small maps of the random histories, everybody internal but n/0/0 and n/1/0, coin to spend,
    // a sight radius that takes in both centres, markets with 2,000 coin, and wood at 100 in s/1 (a test-only edit of the genesis market row)
    const params = g2With({
      map: { width: '16', height: '12', lattice: '4' },
      settlements: { count: '2', radius: '2', minSpacing: '5' },
      npcsPerSettlement: '4',
      principals: { pA: ['n/0/0', 'n/1/0'] },
      start: { coin: '40', grain: '9' },
      market: { coin: '2000' },
      laws: { sightRadius: '8' },
    });
    let set = 0;
    let dropped = 0;
    let delivered = 0;
    for (const seed of G2_SMALL_SEEDS) {
      const env = makeWorldEnv(seed, params, testRegistry());
      const g = genesis(env).state;
      const edit = g.edit();
      const s1 = g.get('market', 's/1')!;
      edit.put('market', 's/1', { ...s1, prices: { ...s1.prices, wood: '100' } });
      let state = edit.build();
      const genesisTotals = totals(state);
      for (let i = 0; i < 300; i++) {
        const result = tick(state, env);
        checkTick({ kind: 'tick', code: 'TICKED', before: state, after: result.state, commit: result.commit }, env);
        checkState(result.state, params, genesisTotals);
        for (const ch of result.commit.record.control) {
          if (ch.table !== 'mind') continue;
          const was = (ch.before as any)?.intent ?? null;
          const now = (ch.after as any)?.intent ?? null;
          if (now !== null && indepC1(now) !== indepC1(was)) set += 1;
          if (now === null && was !== null) dropped += 1;
        }
        for (const d of result.commit.deltas) {
          if (d.cause.orderId === null || !d.cause.orderId.startsWith('m/')) continue;
          const intent = (state.get('mind', result.state.get('order', d.cause.orderId)!.actorId)?.intent ?? null);
          for (const op of d.ops) if (op.kind === 'SELL' && intent !== null && intent.resource === op.resource) delivered += 1;
        }
        state = result.state;
      }
    }
    expect(set).toBeGreaterThan(0);
    expect(dropped).toBeGreaterThan(0);
    expect(delivered).toBeGreaterThan(0);
  }, 240_000);
});
