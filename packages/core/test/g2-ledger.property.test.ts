// The resource ledger of phase1-rules-m1 §3.6 as a property: at every commit of
// random g2 histories (WORK / CRAFT / TRANSFER / MOVE / cancels / re-sends / rule
// switches and ticks across day boundaries and seasons) and for every resource,
//   Σ balance.qty = genesis + sources.craft + sources.harvest − sinks.craft − sinks.eat − sinks.wear − sinks.build.
// Besides: no negative balance, no site above its cap, toolWear < toolLife,
// hunger <= hungerMax, every delta conserves on its own, the daily job runs exactly
// at day starts and first, the derived indexes and the hash tree follow the rows,
// and no transition alters a state it was given. phase1-rules-m4: the daily head
// tax, background population and rumour equal an independent integer model of
// §4–§7 at every day start (population meals in the grain ledger), the population
// invariant of §3 holds at every commit, board rows change only in the daily job,
// and beliefs only in thinks (from a failure, a board in sight, or a market in sight).
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { accept, applyCommit, dayOf, g2Numbers, genesis, isDayStart, makeWorldEnv, rootCost, stageCost, testRegistry, tick } from '../src/index.ts';
import type { CommitBundle, G2Params, WorldEnv, WorldState } from '../src/index.ts';
import { BELIEF_PARAMS, BELIEF_SEED, g2With } from './g2-helpers.ts';
import { G2_SMALL_SEEDS, driveG2, g2ScenarioArb } from './g2-history.ts';
import type { G2Step } from './g2-history.ts';
import { expectIndexesMatchRows, expectRootsConsistent, indepC1, snapshotOf } from './helpers.ts';
import { fcParams } from './history.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

const RESOURCES = ['coin', 'grain', 'ore', 'tools', 'wood'];
const TRADED_R = ['grain', 'ore', 'tools', 'wood'] as const;
const INT = /^(0|[1-9][0-9]*)$/;

type Intent = { resource: string; from: string; to: string; untilTick: string } | null;

/** min(coin div bid, max(0, 2 × target − stock)): the buying depth of phase1-rules-m5 §4, worked out here. */
function buyingDepth(coin: bigint, price: bigint, bidPerMille: bigint, stock: bigint, target: bigint): bigint {
  const scaled = (price * bidPerMille) / 1000n;
  const affordable = coin / (scaled < 1n ? 1n : scaled);
  const room = 2n * target - stock;
  const ceiling = room > 0n ? room : 0n;
  return affordable < ceiling ? affordable : ceiling;
}

/** The published depth of a market (phase1-rules-m3 §4, phase1-rules-m5 §4), worked out here from the balances, asks and targets. */
function depthOf(state: WorldState, settlementId: string, params: G2Params): { bidDepth: Record<string, string>; askDepth: Record<string, string> } {
  const qty = (r: string): bigint => BigInt(state.get('balance', [settlementId, r])?.qty ?? '0');
  const prices = state.get('market', settlementId)!.prices as Record<string, string>;
  const bidDepth: Record<string, string> = {};
  const askDepth: Record<string, string> = {};
  for (const r of TRADED_R) {
    bidDepth[r] = buyingDepth(qty('coin'), BigInt(prices[r]!), BigInt(params.market.bidPerMille), qty(r), BigInt(params.market.target[r])).toString();
    askDepth[r] = qty(r).toString();
  }
  return { bidDepth, askDepth };
}

/** The whole-map steps between two settlement centres, worked out here once per world (cells never change). */
const centreStepsMemo = new WeakMap<G2Params, Map<string, bigint | null>>();
function centreSteps(state: WorldState, params: G2Params, a: string, b: string): bigint | null {
  let memo = centreStepsMemo.get(params);
  if (memo === undefined) {
    memo = new Map();
    centreStepsMemo.set(params, memo);
  }
  const key = `${state.tableHash('cell')} ${a} ${b}`; // the same params on another seed is another map
  if (!memo.has(key)) {
    const A = state.get('settlement', a)!;
    const B = state.get('settlement', b)!;
    memo.set(key, stepsBetween(state, [A.x, A.y], [B.x, B.y]));
  }
  return memo.get(key)!;
}

/** The crop of a field on day `day` (phase1-rules-m1 §5), worked out here day by day. */
function fieldCrop(params: G2Params, site: { stock: string; asOfDay: string }, day: bigint): bigint {
  const cap = BigInt(params.laws.fieldCap);
  const stock = BigInt(site.stock);
  if (stock >= cap) return stock;
  let growing = 0n;
  for (let d = BigInt(site.asOfDay) + 1n; d <= day; d += 1n) {
    const season = (d % BigInt(params.calendar.daysPerYear)) / BigInt(params.calendar.daysPerSeason);
    if (params.laws.growingSeasons.includes(season.toString())) growing += 1n;
  }
  const grown = stock + BigInt(params.laws.fieldGrowth) * growing;
  return grown < cap ? grown : cap;
}

type Pop = { count: bigint; hungerDays: bigint; birthAcc: bigint; toolAcc: bigint; births: bigint; deaths: bigint; migratedIn: bigint; migratedOut: bigint; incarnated: bigint };

/**
 * The daily job of phase1-rules-m4 §4 steps 1–5 as an independent integer model on the state at the
 * start of a day-start tick: NPC meals, head tax, the background population (all meals, then death,
 * birth and migration settlement by settlement) and the prices on the stock that is left.
 */
function dailyModel(before: WorldState, params: G2Params, T: bigint) {
  const N = (v: string): bigint => BigInt(v);
  const day = T / N(params.calendar.ticksPerDay);
  const held = new Map<string, bigint>();
  const qty = (a: string, r: string): bigint => held.get(`${a} ${r}`) ?? N(before.get('balance', [a, r])?.qty ?? '0');
  const setQty = (a: string, r: string, v: bigint): void => void held.set(`${a} ${r}`, v);
  let eaters = 0n;
  const persons = before.rows('actor').filter((a) => a.kind === 'person' && a.status === 'active').map((a) => a.actorId);
  for (const a of persons) {
    if (qty(a, 'grain') >= 1n) {
      setQty(a, 'grain', qty(a, 'grain') - 1n);
      eaters += 1n;
    }
  }
  // phase1-rules-m5 §3: pay = min(coin, head + coin × wealthPerMille div 1000)
  const head = N(params.tax.head);
  const wpm = N(params.tax.wealthPerMille);
  for (const a of persons) {
    const c = qty(a, 'coin');
    const due = head + (c * wpm) / 1000n;
    const pay = due < c ? due : c;
    if (pay === 0n) continue;
    const home = before.get('npc', a)!.home;
    setQty(a, 'coin', c - pay);
    setQty(home, 'coin', qty(home, 'coin') + pay);
  }
  const P = params.population;
  const ids = before.rows('settlement').map((x) => x.settlementId);
  const pop = new Map<string, Pop>();
  for (const id of ids) {
    const row = before.get('population', id)!;
    pop.set(id, {
      count: N(row.count),
      hungerDays: N(row.hungerDays),
      birthAcc: N(row.birthAcc),
      toolAcc: N(row.toolAcc),
      births: N(row.births),
      deaths: N(row.deaths),
      migratedIn: N(row.migratedIn),
      migratedOut: N(row.migratedOut),
      incarnated: N(row.incarnated),
    });
  }
  // phase1-rules-m5 §4a, §4b: each population works its settlement's fields before anybody eats, half as much
  // without tools, never beyond the granary cap; its tools wear out
  const sites = new Map<string, { stock: string; asOfDay: string }>();
  const produced = new Map<string, { want: bigint; got: bigint; crop: bigint; cap: bigint }>();
  let worn = 0n;
  for (const id of ids) {
    const x = pop.get(id)!;
    const need = (x.count * N(P.grainPerMille) + 999n) / 1000n;
    const tools = qty(id, 'tools');
    let w0 = (x.count * N(P.workPerMille) + 999n) / 1000n;
    if (tools === 0n) w0 = (w0 + 1n) / 2n;
    const room = 2n * N(params.market.target.grain) - qty(id, 'grain') + need;
    const cap = room > 0n ? room : 0n;
    const want = w0 < cap ? w0 : cap;
    let got = 0n;
    let crop = 0n;
    for (const site of before.rows('site')) {
      if (site.kind !== 'field' || site.settlement !== id) continue;
      const avail = fieldCrop(params, site, day);
      crop += avail;
      const q = want - got < avail ? want - got : avail;
      if (q < 1n) continue;
      sites.set(`${site.x},${site.y}`, { stock: (avail - q).toString(), asOfDay: day.toString() });
      got += q;
    }
    produced.set(id, { want, got, crop, cap });
    setQty(id, 'grain', qty(id, 'grain') + got);
    if (tools >= 1n) {
      let acc = x.toolAcc + x.count * N(P.toolWearPerMille);
      const k = acc / 1000n < tools ? acc / 1000n : tools;
      setQty(id, 'tools', tools - k);
      worn += k;
      acc -= k * 1000n;
      x.toolAcc = acc < 999n ? acc : 999n;
    }
  }
  let built = 0n;
  let popEaten = 0n;
  for (const id of ids) {
    const x = pop.get(id)!;
    const need = (x.count * N(P.grainPerMille) + 999n) / 1000n; // rounded up
    const g = qty(id, 'grain');
    const eat = need < g ? need : g;
    setQty(id, 'grain', g - eat);
    popEaten += eat;
    x.hungerDays = eat < need ? x.hungerDays + 1n : 0n;
  }
  for (const id of ids) {
    const x = pop.get(id)!;
    if (x.hungerDays >= N(P.starveDays) && x.count >= 1n) {
      const share = (x.count * N(P.deathPerMille)) / 1000n;
      const k = x.count < (share > 1n ? share : 1n) ? x.count : share > 1n ? share : 1n;
      x.count -= k;
      x.deaths += k;
    }
    if (x.hungerDays === 0n && day % N(P.birthEveryDays) === 0n && x.count >= 1n) {
      x.birthAcc += x.count * N(P.birthPerMille);
      const room = N(P.max) - x.count;
      let b = x.birthAcc / 1000n < room ? x.birthAcc / 1000n : room;
      x.birthAcc %= 1000n;
      // phase1-rules-m5 §4b: a birth needs woodPerBirth wood
      const perBirth = N(P.woodPerBirth);
      if (perBirth >= 1n) {
        const homes = qty(id, 'wood') / perBirth;
        if (homes < b) b = homes;
        setQty(id, 'wood', qty(id, 'wood') - b * perBirth);
        built += b * perBirth;
      }
      x.count += b;
      x.births += b;
    }
    if (x.hungerDays >= N(P.migrateDays)) {
      const m = (x.count * N(P.migratePerMille)) / 1000n;
      const richer = ids.filter((u) => u !== id && qty(u, 'grain') > qty(id, 'grain'));
      richer.sort((a, b) => (qty(b, 'grain') > qty(a, 'grain') ? 1 : qty(b, 'grain') < qty(a, 'grain') ? -1 : a < b ? -1 : 1));
      if (m >= 1n && richer.length > 0) {
        const u = pop.get(richer[0]!)!;
        const room = N(P.max) - u.count;
        const moving = m < room ? m : room;
        x.count -= moving;
        x.migratedOut += moving;
        u.count += moving;
        u.migratedIn += moving;
      }
    }
  }
  const prices = new Map<string, Record<string, string>>();
  for (const id of ids) {
    const was = before.get('market', id)!.prices as Record<string, string>;
    const now: Record<string, string> = {};
    for (const r of TRADED_R) {
      const p0 = N(was[r]!);
      const G = N(params.market.target[r]);
      const I = qty(id, r);
      let p1 = p0;
      if (I < G) {
        const step = (p0 * (G - I)) / (10n * G);
        p1 = p0 + (step > 1n ? step : 1n);
        if (p1 > N(params.market.priceMax)) p1 = N(params.market.priceMax);
        // phase1-rules-m4 §8a: held at what the market can pay for the shortfall
        const c = qty(id, 'coin') / (G - I);
        let a = (c * 1000n) / N(params.market.bidPerMille);
        if (a > N(params.market.priceMax)) a = N(params.market.priceMax);
        if (a < N(params.market.priceMin)) a = N(params.market.priceMin);
        if (p1 > a) p1 = a;
        if (p1 < N(params.market.priceMin)) p1 = N(params.market.priceMin);
      } else if (I > G) {
        const step = (p0 * (I - G)) / (10n * G);
        p1 = p0 - (step > 1n ? step : 1n);
        if (p1 < N(params.market.priceMin)) p1 = N(params.market.priceMin);
      }
      now[r] = p1.toString();
    }
    prices.set(id, now);
  }
  return { day, qty, eaters, popEaten, pop, prices, ids, sites, produced, worn, built };
}

/** A row as the daily job's delta left it (the delta's after-row, else the row at the start of the tick). */
function afterDaily(step: Extract<G2Step, { kind: 'tick' }>): (table: string, key: unknown) => any {
  const changed = new Map<string, unknown>();
  for (const ch of step.commit.deltas[0]!.changes) changed.set(`${ch.table} ${indepC1(ch.key)}`, ch.after);
  return (table, key) => {
    const k = `${table} ${indepC1(key)}`;
    return changed.has(k) ? changed.get(k) : step.before.get(table as never, key as never);
  };
}

/** phase1-rules-m4 §4–§7 at a day start: the daily delta and the board rows against the model. */
function checkDailyM4(step: Extract<G2Step, { kind: 'tick' }>, params: G2Params, T: bigint): void {
  const model = dailyModel(step.before, params, T);
  const row = afterDaily(step);
  for (const id of model.ids) {
    const x = model.pop.get(id)!;
    expect(row('population', id), `population of ${id} on day ${model.day.toString()}`).toEqual({
      settlementId: id,
      count: x.count.toString(),
      hungerDays: x.hungerDays.toString(),
      birthAcc: x.birthAcc.toString(),
      toolAcc: x.toolAcc.toString(),
      births: x.births.toString(),
      deaths: x.deaths.toString(),
      migratedIn: x.migratedIn.toString(),
      migratedOut: x.migratedOut.toString(),
      incarnated: x.incarnated.toString(),
    });
    for (const r of ['coin', 'grain', 'tools', 'wood']) expect(BigInt(row('balance', [id, r])?.qty ?? '0'), `${r} of ${id} after the daily job`).toBe(model.qty(id, r));
    expect(row('market', id)?.prices, `prices of ${id}`).toEqual(model.prices.get(id));
    // §8a as a property: below its target, a market can pay its bid for the whole shortfall, unless the price is at priceMin
    const coin = BigInt(row('balance', [id, 'coin'])?.qty ?? '0');
    for (const r of TRADED_R) {
      const I = BigInt(row('balance', [id, r])?.qty ?? '0');
      const G = BigInt(params.market.target[r]);
      const price = BigInt(row('market', id).prices[r]);
      if (I >= G || price === BigInt(params.market.priceMin)) continue;
      const scaled = (price * BigInt(params.market.bidPerMille)) / 1000n;
      expect((scaled < 1n ? 1n : scaled) * (G - I) <= coin, `${id} cannot pay its bid for its ${r} shortfall`).toBe(true);
    }
  }
  for (const a of step.before.rows('actor')) {
    if (a.kind === 'person') expect(BigInt(row('balance', [a.actorId, 'coin'])?.qty ?? '0'), `coin of ${a.actorId} after the tax`).toBe(model.qty(a.actorId, 'coin'));
  }
  const ledger = (l: any): bigint => BigInt(l.sinks.eat);
  expect(ledger(row('ledger', 'grain')) - ledger(step.before.get('ledger', 'grain')), 'grain eaten by persons and populations').toBe(model.eaters + model.popEaten);
  // phase1-rules-m5 §4a: what each population harvested, from which fields, and in the ledger; never more than it
  // wanted or than its fields' crop
  let produced = 0n;
  for (const [id, x] of model.produced) {
    expect(x.got <= x.want && x.got <= x.crop && x.got <= x.cap, `${id} produced ${x.got.toString()}`).toBe(true);
    produced += x.got;
  }
  // §4b: tools worn and wood built, in the ledger; births never beyond wood div woodPerBirth
  const sink = (r: string, f: 'wear' | 'build'): bigint => BigInt(row('ledger', r).sinks[f]) - BigInt(step.before.get('ledger', r)!.sinks[f]);
  expect(sink('wood', 'build'), 'wood built into homes').toBe(model.built);
  expect(sink('tools', 'wear'), 'tools worn by the populations').toBe(model.worn);
  if (params.population.woodPerBirth !== '0') {
    for (const id of model.ids) {
      const born = BigInt(row('population', id).births) - BigInt(step.before.get('population', id)!.births);
      const wood = BigInt(step.before.get('balance', [id, 'wood'])?.qty ?? '0');
      expect(born <= wood / BigInt(params.population.woodPerBirth), `${id} had ${born.toString()} births with ${wood.toString()} wood`).toBe(true);
    }
  }
  const harvest = (l: any): bigint => BigInt(l.sources.harvest);
  expect(harvest(row('ledger', 'grain')) - harvest(step.before.get('ledger', 'grain')), 'grain harvested by the populations').toBe(produced);
  const daily = step.commit.deltas[0]!.changes.filter((ch) => ch.table === 'site');
  expect(daily.map((ch) => ch.key as string).sort()).toEqual([...model.sites.keys()].sort());
  for (const ch of daily) expect(ch.after, `field ${ch.key as string}`).toMatchObject(model.sites.get(ch.key as string)!);
  // the rumour (§7): exactly the pairs due today, with the values the daily job left
  const bpm = BigInt(params.market.bidPerMille);
  const expected = new Map<string, unknown>();
  for (const host of model.ids) {
    for (const about of model.ids) {
      if (host === about) continue;
      const dist = centreSteps(step.before, params, host, about);
      if (dist === null) continue;
      if (params.rumour.cellsPerDay === '0') continue; // the rumour is off
      const q = dist / BigInt(params.rumour.cellsPerDay);
      const iv = q > 1n ? q : 1n;
      if (model.day % iv !== 0n) continue;
      const centre = step.before.get('settlement', about)!;
      const prices = model.prices.get(about)!;
      const bidDepth: Record<string, string> = {};
      const askDepth: Record<string, string> = {};
      for (const r of TRADED_R) {
        bidDepth[r] = buyingDepth(model.qty(about, 'coin'), BigInt(prices[r]!), bpm, model.qty(about, r), BigInt(params.market.target[r])).toString();
        askDepth[r] = model.qty(about, r).toString();
      }
      expected.set(indepC1([host, about]), { host, about, x: centre.x, y: centre.y, prices, bidDepth, askDepth, seenAt: T.toString() });
    }
  }
  const boards = step.commit.record.control.filter((ch) => ch.table === 'board');
  expect(boards.map((ch) => indepC1(ch.key)).sort()).toEqual([...expected.keys()].sort());
  for (const ch of boards) expect(ch.after, `board ${indepC1(ch.key)}`).toEqual(expected.get(indepC1(ch.key)));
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
    for (const v of [l.genesis, l.sources.craft, l.sources.harvest, l.sinks.craft, l.sinks.eat, l.sinks.wear, l.sinks.build]) expect(v).toMatch(INT);
    if (l.resource !== 'wood') expect(l.sinks.build).toBe('0');
    expect(BigInt(l.genesis), `genesis of ${l.resource} never changes`).toBe(genesisTotals.get(l.resource));
    const expected = BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear) - BigInt(l.sinks.build);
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
    // phase2-rules-m3 §3.4 by construction: one body op a stage, ticksPerStep after a stage with a MOVE
    o.plan!.forEach((st, i) => {
      expect(st.ops.filter((op) => op.kind === 'MOVE' || op.kind === 'WORK' || op.kind === 'CRAFT').length <= 1, `${o.orderId} stage ${String(i)}`).toBe(true);
      if (i >= 1 && o.plan![i - 1]!.ops.some((op) => op.kind === 'MOVE')) expect(BigInt(st.after) >= n.ticksPerStep, `${o.orderId} stage ${String(i)}`).toBe(true);
    });
    // cut down to the structural limits of a command (phase1-rules-m2 §6.7), cost(0) also to mindBudget (phase2-rules-m1 §12)
    expect(stageCost(o.plan!, 0) <= BigInt(params.limits.tickBudget)).toBe(true);
    expect(stageCost(o.plan!, 0) <= BigInt(params.limits.mindBudget)).toBe(true);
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
  // phase1-rules-m4 §3: the population invariant; board rows about another real settlement, at its centre
  let counts = 0n;
  let changes = 0n;
  let incarnated = 0n;
  let migratedIn = 0n;
  let migratedOut = 0n;
  for (const row of state.rows('population')) {
    for (const v of [row.count, row.hungerDays, row.birthAcc, row.toolAcc, row.births, row.deaths, row.migratedIn, row.migratedOut, row.incarnated]) expect(v).toMatch(INT);
    expect(BigInt(row.birthAcc) < 1000n, `birthAcc of ${row.settlementId}`).toBe(true);
    expect(row.toolAcc).toMatch(INT);
    expect(BigInt(row.toolAcc) <= 999n, `toolAcc of ${row.settlementId}`).toBe(true);
    expect(BigInt(row.count) <= BigInt(params.population.max), `${row.settlementId} above population.max`).toBe(true);
    // phase1-rules-m4 §6.1: need is rounded up, so nobody lives on nothing
    const need = (BigInt(row.count) * BigInt(params.population.grainPerMille) + 999n) / 1000n;
    if (BigInt(row.count) >= 1n && params.population.grainPerMille !== '0') expect(need >= 1n).toBe(true);
    counts += BigInt(row.count);
    changes += BigInt(row.births) - BigInt(row.deaths);
    migratedIn += BigInt(row.migratedIn);
    migratedOut += BigInt(row.migratedOut);
    incarnated += BigInt(row.incarnated);
  }
  expect(state.size('population')).toBe(state.size('settlement'));
  // phase2-rules-m1 §5: incarnation takes people out of the background population
  expect(counts, 'Σ count = Σ start + Σ births − Σ deaths − Σ incarnated').toBe(BigInt(state.size('settlement')) * BigInt(params.population.start) + changes - incarnated);
  expect(incarnated, 'one incarnation per incarnated body').toBe(BigInt(state.get('counters', 'counters')!.incarnations!));
  expect(migratedIn, 'Σ migratedIn = Σ migratedOut').toBe(migratedOut);
  for (const b of state.rows('board')) {
    expect(b.host).not.toBe(b.about);
    expect(state.get('settlement', b.host)).toBeDefined();
    expect(state.get('settlement', b.about)).toMatchObject({ x: b.x, y: b.y });
    expect(BigInt(b.seenAt) <= now && isDayStart(n, BigInt(b.seenAt))).toBe(true);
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
        l === null ? 0n : BigInt(l['sources']['craft']) + BigInt(l['sources']['harvest']) - BigInt(l['sinks']['craft']) - BigInt(l['sinks']['eat']) - BigInt(l['sinks']['wear']) - BigInt(l['sinks']['build']);
      add(String(after?.['resource']), -(net(after) - net(before)));
    }
  }
  for (const [r, v] of move) expect(v, `delta ${delta.deltaSeq} moves ${r} out of thin air`).toBe(0n);
}

/**
 * The pace of the bodies (phase2-rules-m3 §3, §4, §9), along a history: in every tick a body does at most one
 * MOVE / WORK / CRAFT (over every order), two MOVEs of a body are at least ticksPerStep apart, a body op happens
 * at or after the body's readyTick and sets it (MOVE: T + ticksPerStep, WORK / CRAFT: T + 1), and no WORK or
 * CRAFT succeeds at fatigue >= fatigueMax. `lastMove` carries each body's last MOVE tick from tick to tick.
 */
function checkPace(step: Extract<G2Step, { kind: 'tick' }>, params: G2Params, lastMove: Map<string, bigint>): void {
  const n = g2Numbers(params);
  const T = BigInt(step.commit.record.tickAfter);
  const bodyOps = new Map<string, number>();
  for (const d of step.commit.deltas) {
    if (d.cause.orderId === null) continue;
    const actor = step.after.get('order', d.cause.orderId)!.actorId;
    for (const op of d.ops) {
      if (op.kind !== 'MOVE' && op.kind !== 'WORK' && op.kind !== 'CRAFT') continue;
      bodyOps.set(actor, (bodyOps.get(actor) ?? 0) + 1);
      const body = d.changes.find((ch) => ch.table === 'body' && ch.key === actor)!;
      const before = BigInt((body.before as { readyTick?: string }).readyTick ?? '0');
      const now = BigInt((body.after as { readyTick?: string }).readyTick ?? '0');
      expect(T >= before, `${actor} did a ${op.kind} at ${T.toString()} before its readyTick ${before.toString()}`).toBe(true);
      const by = op.kind === 'MOVE' ? n.ticksPerStep : 1n;
      expect(now).toBe(T + by < 9223372036854775807n ? T + by : 9223372036854775807n); // phase2-rules-m3 §10: capped
      if (op.kind === 'MOVE') {
        const last = lastMove.get(actor);
        if (last !== undefined) expect(T - last >= n.ticksPerStep, `${actor} moved at ${last.toString()} and ${T.toString()}`).toBe(true);
        lastMove.set(actor, T);
      } else {
        const vital = d.changes.find((ch) => ch.table === 'vital' && ch.key === actor)!;
        expect(BigInt((vital.before as { fatigue: string }).fatigue) < n.fatigueMax, `${actor} worked exhausted`).toBe(true);
      }
    }
  }
  for (const [actor, count] of bodyOps) expect(count, `body ops of ${actor} at ${T.toString()}`).toBe(1);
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
    const fed = dailyModel(step.before, params, T);
    expect(fed.eaters).toBe(eaters);
    expect(eatenBySystem).toBe(eaters + fed.popEaten); // phase1-rules-m4 §6: the populations eat market grain
    expect(eat(step.after) - eat(step.before)).toBe(eaters + fed.popEaten); // no order eats
    checkDailyM4(step, params, T);
  } else {
    expect(sys).toEqual([]);
    expect(commit.record.control.filter((ch) => ch.table === 'board'), 'board rows change only in the daily job').toEqual([]);
  }
  // phase1-rules-m5 §4 / §6: a sale into a market never takes its stock beyond 2 × target
  for (const d of commit.deltas) {
    if (!d.ops.some((op) => op.kind === 'SELL')) continue;
    for (const ch of d.changes) {
      if (ch.table !== 'balance') continue;
      const row = ch.after as { actorId: string; resource: string; qty: string };
      if (step.before.get('settlement', row.actorId) === undefined || row.resource === 'coin') continue;
      const target = BigInt((params.market.target as Record<string, string>)[row.resource]!);
      expect(BigInt(row.qty) <= 2n * target, `a sale took ${row.actorId}'s ${row.resource} to ${row.qty}, beyond 2 × ${target.toString()}`).toBe(true);
    }
  }
  // the population changes only in the daily delta
  commit.deltas.forEach((d) => {
    if (d.cause.orderId !== null) for (const ch of d.changes) expect(ch.table).not.toBe('population');
  });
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
    if (!inWindow(actorId, settlementId)) {
      // learnt from a board in sight (phase1-rules-m4 §8.2): a row about this settlement, seen later than the old belief
      const before = ch.before as typeof after | null;
      const fromBoard = step.after.rows('settlement').some((h) => {
        if (!inWindow(actorId, h.settlementId)) return false;
        const board = step.after.get('board', [h.settlementId, settlementId]);
        if (board === undefined) return false;
        const { host: _h, about: _a, ...told } = board;
        return indepC1(told) === indepC1({ x: after.x, y: after.y, prices: after.prices, bidDepth: after.bidDepth, askDepth: after.askDepth, seenAt: after.seenAt });
      });
      if (fromBoard) {
        if (before !== null) expect(BigInt(after.seenAt) > BigInt(before.seenAt), `${actorId} took an older board about ${settlementId}`).toBe(true);
        continue;
      }
      // learnt from a failed order, out of sight: only that depth, to "0", dated T (phase1-rules-m4 §8c)
      const failure = lastFailureOf(actorId);
      expect(failure, `${actorId} changed a belief about ${settlementId} without seeing it or failing there`).not.toBeNull();
      expect(failure!.settlementId).toBe(settlementId);
      expect(inWindow(actorId, settlementId)).toBe(false);
      const side = failure!.side === 'SELL' ? 'bidDepth' : 'askDepth';
      expect(before).not.toBeNull();
      expect(after).toEqual({ ...before!, [side]: { ...before![side], [failure!.resource]: '0' }, seenAt: T.toString() });
      continue;
    }
    expect(after.seenAt).toBe(T.toString());
    expect(after.prices).toEqual(step.after.get('market', settlementId)!.prices);
    // and the depth the market publishes after this tick's jobs (§4, §7.2)
    const depth = depthOf(step.after, settlementId, params);
    expect(after.bidDepth).toEqual(depth.bidDepth);
    expect(after.askDepth).toEqual(depth.askDepth);
    expect(inWindow(actorId, settlementId), `${actorId} saw ${settlementId} from outside its window`).toBe(true);
  }
  // §7.2 失敗からの学習, per thinker: lastOrder names the order made at this think (or is null); a MARKET_EMPTY
  // failure of the previous one is remembered (depth "0", seenAt kept) unless the market is in sight or a newer
  // board in sight tells about it, and the same failing market op is not built again from such an unchanged view
  for (const actorId of thinkers) {
    const mindAfter = step.after.get('mind', actorId)!;
    const created = commit.record.control.some((ch) => ch.table === 'order' && ch.before === null && ch.key === `m/${T.toString()}/${actorId}`);
    expect(mindAfter.lastOrder).toBe(created ? `m/${T.toString()}/${actorId}` : null);
    const failure = lastFailureOf(actorId);
    if (failure === null) continue;
    const belief = step.after.get('belief', [actorId, failure.settlementId]);
    if (belief === undefined || inWindow(actorId, failure.settlementId)) continue;
    // dated T (§8c), no board can be newer: the zero stands
    const side = failure.side === 'SELL' ? 'bidDepth' : 'askDepth';
    expect((belief[side] as Record<string, string>)[failure.resource], `${actorId} forgot that ${failure.settlementId} could not take its order`).toBe('0');
    expect(belief.seenAt).toBe(T.toString());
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
    if (order.issuer[0] === 'sys/routine') continue; // routine orders (phase2-rules-m1 §8): see g2-muse.property.test.ts
    expect(order.orderId).toBe(`m/${commit.record.tickAfter}/${order.actorId as string}`);
    // phase2-rules-m3 §3.3: max(T + 1, readyTick) — the body as the jobs of T left it
    const ready = BigInt(step.after.get('body', order.actorId)?.readyTick ?? '0');
    expect(step.after.get('job', `${order.orderId as string}/0`)?.dueTick).toBe((ready > T + 1n ? ready : T + 1n).toString());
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
  // resource at its "from" (unless cut down to moves), until T + ticksPerDay + (ticksPerStep + 1)·(travel + D);
  // a carrier (phase1-rules-m4 §8b: live intent, resource held) either sets off to sell all of it at "to" (an
  // order of moves ending, if whole, in that sale) or, when that sale is impossible, drops the intent; it never rests
  const feasible = (actorId: string, intent: NonNullable<Intent>): boolean => {
    const belief = step.after.get('belief', [actorId, intent.to]);
    if (belief === undefined) return false;
    const body = step.after.get('body', actorId)!;
    if (stepsBetween(step.after, [body.x, body.y], [belief.x, belief.y]) === null) return false;
    return BigInt((belief.bidDepth as Record<string, string>)[intent.resource] ?? '0') >= 1n;
  };
  const holds = (actorId: string, r: string): bigint => BigInt(step.after.get('balance', [actorId, r])?.qty ?? '0');
  for (const [actorId, ch] of mindRows) {
    const was = ((ch.before as any)?.intent ?? null) as Intent;
    const now = ((ch.after as any)?.intent ?? null) as Intent;
    const stale = was === null || holds(actorId, was.resource) === 0n || T > BigInt(was.untilTick);
    if (was !== null && !stale) {
      const committed = step.after.get('order', `m/${T.toString()}/${actorId}`);
      if (feasible(actorId, was)) {
        expect(now, `${actorId} gave up a possible committed sale`).toEqual(was);
        expect(committed, `${actorId} rested while committed to carry ${was.resource} to ${was.to}`).toBeDefined();
        const ops = committed!.plan!.flatMap((st) => st.ops) as { kind: string; resource?: string; qty?: string; toX?: string; toY?: string }[];
        for (const op of ops.slice(0, -1)) expect(op.kind).toBe('MOVE');
        const last = ops.at(-1)!;
        if (last.kind !== 'MOVE') {
          const belief = step.after.get('belief', [actorId, was.to])!;
          const q = [holds(actorId, was.resource), n.maxTradeQty, BigInt((belief.bidDepth as Record<string, string>)[was.resource]!)].reduce((a, b) => (a < b ? a : b));
          expect(last).toEqual({ kind: 'SELL', resource: was.resource, qty: q.toString() });
          const moves = ops.filter((op) => op.kind === 'MOVE');
          const body = step.after.get('body', actorId)!;
          const end = moves.length === 0 ? [body.x, body.y] : [moves.at(-1)!.toX!, moves.at(-1)!.toY!];
          expect(settlementAt(step.after, end[0]!, end[1]!)).toBe(was.to);
        }
        continue;
      }
      // impossible: dropped; a fresh choice (even a new trade) may follow in the same think
      expect(now === null || indepC1(now) !== indepC1(was), `${actorId} kept an intent whose sale is impossible`).toBe(true);
    }
    if (now !== null && indepC1(now) !== indepC1(was)) {
      const order = step.after.get('order', `m/${T.toString()}/${actorId}`);
      expect(order, `${actorId} took up an intent without a trade choice`).toBeDefined();
      const fromCentre = step.after.get('settlement', now.from)!;
      const toCentre = step.after.get('settlement', now.to)!;
      const here = step.after.get('body', actorId)!;
      const travel = stepsBetween(step.after, [here.x, here.y], [fromCentre.x, fromCentre.y]);
      const D = stepsBetween(step.after, [fromCentre.x, fromCentre.y], [toCentre.x, toCentre.y]);
      expect(travel !== null && D !== null).toBe(true);
      expect(now.untilTick).toBe((T + n.ticksPerDay + (n.ticksPerStep + 1n) * (travel! + D!)).toString());
      const last = order!.plan!.at(-1)!.ops[0] as { kind: string; resource?: string };
      if (last.kind !== 'MOVE') {
        expect(last).toMatchObject({ kind: 'BUY', resource: now.resource });
        const moves = order!.plan!.map((st) => st.ops[0] as { kind: string; toX?: string; toY?: string }).filter((op) => op.kind === 'MOVE');
        const body = step.after.get('body', actorId)!;
        const goal = moves.length === 0 ? [body.x, body.y] : [moves.at(-1)!.toX!, moves.at(-1)!.toY!];
        expect(settlementAt(step.after, goal[0]!, goal[1]!)).toBe(now.from);
      }
      if (was !== null && !stale) expect(feasible(actorId, was), `${actorId} took up a second cargo while one was live`).toBe(false);
    } else if (now === null && was !== null) {
      expect(stale || !feasible(actorId, was), `${actorId} dropped a live intent`).toBe(true);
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
        const lastMove = new Map<string, bigint>();
        const result = driveG2(scenario, (step, env) => {
          genesisTotals ??= totals(step.before);
          if (step.kind === 'tick') {
            checkTick(step, env);
            checkPace(step, scenario.params, lastMove);
          }
          else if (step.commit !== null) for (const d of step.commit.deltas) checkDelta(d);
          // acceptance / switching never touch state rows (an incarnation does: phase2-rules-m1 §5)
          if (step.kind !== 'tick' && step.kind !== 'incarnate' && step.commit !== null) expect(step.commit.stateChanges).toEqual([]);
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
  }, 600_000);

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
  }, 600_000);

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
          // phase1-rules-m4
          for (const d of step.commit.deltas) {
            for (const ch of d.changes) {
              if (ch.table !== 'population' || ch.before === null) continue;
              const b = ch.before as any;
              const x = ch.after as any;
              if (x.births !== b.births) seen.add('pop-birth');
              if (x.deaths !== b.deaths) seen.add('pop-death');
              if (x.migratedOut !== b.migratedOut) seen.add('pop-migrate');
              if (x.hungerDays !== '0') seen.add('pop-hungry');
            }
            if (d.cause.orderId === null && d.changes.some((ch) => ch.table === 'balance' && (ch.after as any).resource === 'coin' && (ch.after as any).actorId.startsWith('s/'))) seen.add('tax-paid');
          }
          if (step.commit.record.control.some((ch) => ch.table === 'board')) seen.add('board-written');
          // phase1-rules-m5 §4a: a population took grain from its fields
          const first = step.commit.deltas[0];
          if (first !== undefined && first.cause.orderId === null && first.changes.some((ch) => ch.table === 'site')) seen.add('pop-work');
          // phase1-rules-m5 §4b: tools worn by a population, wood built into homes
          const sink = (s: WorldState, r: string, f: string): string => (s.get('ledger', r)!.sinks as Record<string, string>)[f]!;
          if (sink(step.after, 'wood', 'build') !== sink(step.before, 'wood', 'build')) seen.add('pop-built');
          if (step.after.rows('population').some((row) => row.toolAcc !== '0')) seen.add('pop-tool-wear');
          for (const ch of step.commit.record.control) {
            if (ch.table !== 'belief') continue;
            const [actorId, about] = ch.key as [string, string];
            const body = step.after.get('body', actorId)!;
            const centre = step.after.get('settlement', about)!;
            const far = (a: string, b: string): bigint => (BigInt(a) > BigInt(b) ? BigInt(a) - BigInt(b) : BigInt(b) - BigInt(a));
            const sight = BigInt(scenario.params.laws.sightRadius);
            if (far(centre.x, body.x) > sight || far(centre.y, body.y) > sight) if ((ch.after as any).seenAt !== (ch.before as any)?.seenAt) seen.add('belief-from-board');
          }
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
      // a cancel that catches a live g2 order, and (since r11's one body op a tick) a finished CRAFT, are rare: the fixed sample reaches them
      { numRuns: 150, seed: 1 },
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
      // phase2-rules-m3 §3.2, §4
      'exec:failed:PACE',
      'exec:failed:EXHAUSTED',
      'price-moved',
      'pop-birth',
      'pop-death',
      // migration needs a hungry settlement next to one with more grain; the unit tests and the world-year cover it
      'pop-hungry',
      'tax-paid',
      'board-written',
      'pop-work',
      'pop-built',
      'pop-tool-wear',
      'belief-from-board',
    ]) {
      expect(seen, `generator never produced ${outcome}; saw ${[...seen].sort().join(" ")}`).toContain(outcome);
    }
  }, 600_000);
});

describe('phase1-rules-m3 §7.2: learning from a failed market order, checked at every commit', () => {
  it('the g2-belief world plus a tool sale by pA after tick 11: n/0/1 fails once out of sight, learns, and every check holds', () => {
    const scenario = { seed: BELIEF_SEED, params: BELIEF_PARAMS };
    const env = makeWorldEnv(scenario.seed, scenario.params, testRegistry());
    let state = genesis(env).state;
    const genesisTotals = totals(state);
    let learnt = 0;
    let failed = 0;
    for (let T = 1; T <= 30; T++) {
      if (T === 12) {
        const command = { schema: 'command-v1', key: 'extra', actor: 'n/0/0', expiresTick: '60', plan: [{ after: '0', ops: [{ kind: 'SELL', resource: 'tools', qty: '1' }] }] };
        const accepted = accept(state, env, 'pA', JSON.stringify(command));
        if (accepted.code !== 'ACCEPTED') throw new Error(`the extra sale was not accepted: ${accepted.code}`);
        state = accepted.state;
      }
      const result = tick(state, env);
      checkTick({ kind: 'tick', code: 'TICKED', before: state, after: result.state, commit: result.commit }, env);
      checkState(result.state, scenario.params, genesisTotals);
      for (const ch of result.commit.record.control) {
        if (ch.table !== 'belief' || ch.before === null) continue;
        // a learned zero (phase1-rules-m4 §8c): one depth to "0", dated T, nothing else changed
        const before = ch.before as Record<string, any>;
        const after = ch.after as Record<string, any>;
        const zeroed = (side: string): boolean =>
          Object.keys(before[side]).filter((r) => after[side][r] !== before[side][r]).every((r) => after[side][r] === '0') &&
          Object.keys(before[side]).some((r) => after[side][r] !== before[side][r]);
        const same = (f: string): boolean => indepC1(after[f]) === indepC1(before[f]);
        if (after['seenAt'] === String(T) && same('prices') && ((zeroed('bidDepth') && same('askDepth')) || (zeroed('askDepth') && same('bidDepth')))) learnt += 1;
      }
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
  }, 600_000);
});
