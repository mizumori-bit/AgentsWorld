import { divNonNeg, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { TRADED, g2Numbers } from '../g2/params.ts';
import type { G2Numbers } from '../g2/params.ts';
import type { WorkingCopy } from '../r2/ops.ts';
import type { SystemJob } from '../r2/tick.ts';
import type { StateDraft } from '../state.ts';
import type { BoardRow, ExpItem, G2Env, PopulationRow } from '../types.ts';
import { availableStock, dayOf, isDayStart } from './calendar.ts';
import { mapSteps } from './mind.ts';
import { appendExp } from './muse.ts';
import { ledgerOf, marketDepth, qtyOf, setQty } from './ops.ts';

/** jobId of the daily system job of day d (phase1-rules-m1 §7). */
export function dailyJobId(day: bigint): string {
  return `sys/day/${day.toString()}`;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/**
 * The daily system job `sys/day/<day(T)>` of a day-start tick T, in the order
 * of phase1-rules-m4 §4 and phase1-rules-m5 §4a, all in one delta: (1) every
 * active person, in actorId byte order, eats one grain if it has one
 * (phase1-rules-m1 §7), (2) then recovers fatigue (phase1-rules-m2 §4); (3) the
 * tax, a head amount plus a share of the coin held, as much as each can pay
 * (phase1-rules-m5 §3); (4) the background population works its settlement's
 * fields (phase1-rules-m5 §4a), then eats, dies, is born and migrates
 * (phase1-rules-m4 §6); (5) the price adjustment on the stock
 * left by 1–4 (phase1-rules-m3 §6), a price below its target held at what the
 * market's coin can pay for the shortfall (phase1-rules-m4 §8a). Then (6) the
 * rumour writes board rows (§7), control rows of the commit, from the state the
 * delta left (none when cellsPerDay is 0).
 *
 * After 3 and before 4 every active person with a muse row (the persons of the
 * meals), in actorId byte order, gets a "daily" experience item
 * (phase2-rules-m1 §4.3, §12): whether it ate grain
 * in 1, its hunger and fatigue after 1–3 and the coin it paid in 3. They are
 * the only experience items of the job, written as control rows right after its
 * delta is applied (before any order job of the tick).
 */
export function dailyJob(env: G2Env, T: bigint): SystemJob {
  const n = g2Numbers(env.params);
  const day = dayOf(n, T);
  const daily: { readonly actorId: string; readonly item: ExpItem }[] = [];
  return {
    jobId: dailyJobId(day),
    run: (view, reader) => {
      let eaten = 0n;
      const ate = new Set<string>();
      const taxPaid = new Map<string, bigint>();
      // 1–2. meals and rest; rows come in C1(key) byte order, which for actor ids (Ids) is their byte order
      for (const actor of reader.rows('actor')) {
        if (actor.kind !== 'person' || actor.status !== 'active') continue;
        const vital = view.get('vital', actor.actorId);
        if (vital === undefined) throw new InvariantError(`person ${actor.actorId} has no vital row`);
        const grain = qtyOf(view, actor.actorId, 'grain');
        let hunger: bigint;
        if (grain >= 1n) {
          setQty(view, actor.actorId, 'grain', grain - 1n);
          eaten += 1n;
          ate.add(actor.actorId);
          hunger = 0n;
        } else {
          const hungrier = BigInt(vital.hunger) + 1n;
          hunger = hungrier < n.hungerMax ? hungrier : n.hungerMax;
        }
        const tired = BigInt(vital.fatigue) - n.fatigueRecovery;
        view.put('vital', actor.actorId, { ...vital, hunger: toIntString(hunger), fatigue: toIntString(tired > 0n ? tired : 0n) });
      }
      // 3. the tax (phase1-rules-m5 §3): the same persons, in the same order, to their home's organisation;
      // due = head + coin × wealthPerMille div 1000, and each pays what it can (no debt is recorded)
      if (n.tax > 0n || n.wealthPerMille > 0n) {
        for (const actor of reader.rows('actor')) {
          if (actor.kind !== 'person' || actor.status !== 'active') continue;
          const npc = view.get('npc', actor.actorId);
          if (npc === undefined) throw new InvariantError(`person ${actor.actorId} has no npc row`);
          const coin = qtyOf(view, actor.actorId, 'coin');
          const pay = min(coin, n.tax + divNonNeg(coin * n.wealthPerMille, 1000n));
          if (pay === 0n) continue;
          setQty(view, actor.actorId, 'coin', coin - pay);
          setQty(view, npc.home, 'coin', qtyOf(view, npc.home, 'coin') + pay);
          taxPaid.set(actor.actorId, pay);
        }
      }
      // the day of each external body, as 1–3 left it (phase2-rules-m1 §4.3)
      for (const muse of reader.rows('muse')) {
        const actor = reader.get('actor', muse.actorId);
        if (actor?.kind !== 'person' || actor.status !== 'active') continue;
        const vital = view.get('vital', muse.actorId);
        if (vital === undefined) throw new InvariantError(`person ${muse.actorId} has no vital row`);
        daily.push({
          actorId: muse.actorId,
          item: {
            kind: 'daily',
            ate: ate.has(muse.actorId),
            hunger: vital.hunger,
            fatigue: vital.fatigue,
            taxPaid: toIntString(taxPaid.get(muse.actorId) ?? 0n),
          },
        });
      }
      // 4. the background population: its work on its settlement's fields (phase1-rules-m5 §4a), then its
      // meals, deaths, births and migration (phase1-rules-m4 §6)
      populationWork(view, reader, n, day);
      eaten += populationDay(view, reader, n, day);
      if (eaten > 0n) {
        const ledger = ledgerOf(view, 'grain');
        view.put('ledger', 'grain', { ...ledger, sinks: { ...ledger.sinks, eat: toIntString(BigInt(ledger.sinks.eat) + eaten) } });
      }
      // 5. the daily price adjustment, settlements in settlementId byte order, resources grain, ore, tools, wood;
      // the coin is the market's after the tax and the population (steps 3–4; step 5 moves no balance)
      for (const settlement of reader.rows('settlement')) {
        const market = view.get('market', settlement.settlementId);
        if (market === undefined) throw new InvariantError(`settlement ${settlement.settlementId} has no market row`);
        const coin = qtyOf(view, settlement.settlementId, 'coin');
        const prices = { ...market.prices };
        for (const r of TRADED) {
          const I = qtyOf(view, settlement.settlementId, r);
          const G = n.target[r];
          let p = adjustedPrice(n, BigInt(market.prices[r]), I, G);
          if (I < G) p = max(n.priceMin, min(p, affordablePrice(n, coin, G - I)));
          prices[r] = toIntString(p);
        }
        view.put('market', settlement.settlementId, { ...market, prices });
      }
    },
    // the daily experience items, then 6. the rumour (phase1-rules-m4 §7)
    control: (draft) => {
      const tick = toIntString(T);
      for (const d of daily) appendExp(draft, d.actorId, d.item, tick);
      rumour(draft, n, T, day);
    },
  };
}

/**
 * The background population's work (phase1-rules-m5 §4a, §4b), settlement by
 * settlement in settlementId byte order. It works w0 = (count × workPerMille +
 * 999) div 1000, halved (rounded up) when its market holds no tools, but never
 * fills the granary beyond twice the grain target: want = min(w0, max(0, 2 ×
 * target − grain + need)), need its meal of the day. It takes the grain from its
 * own settlement's fields, in key C1 byte order, each settled to the day
 * (phase1-rules-m1 §5), q = min(want − got, avail) from each (a site is written
 * only when q ≥ 1), until it has what it wants or the fields are bare; the
 * settlement's organisation gets the grain, the ledger counts it as harvested.
 * Work with tools wears them: toolAcc += count × toolWearPerMille, k = min(toolAcc
 * div 1000, tools) tools are worn out (ledger tools sinks.wear), toolAcc −= 1000k,
 * then toolAcc is kept at most 999.
 */
function populationWork(view: WorkingCopy, reader: StateDraft, n: G2Numbers, day: bigint): void {
  const fields = reader.rows('site').filter((site) => site.kind === 'field');
  let harvested = 0n;
  for (const settlement of reader.rows('settlement')) {
    const P = view.get('population', settlement.settlementId);
    if (P === undefined) throw new InvariantError(`settlement ${settlement.settlementId} has no population row`);
    const count = BigInt(P.count);
    const id = settlement.settlementId;
    const tools = qtyOf(view, id, 'tools');
    const need = divNonNeg(count * n.grainPerMille + 999n, 1000n);
    let w0 = divNonNeg(count * n.workPerMille + 999n, 1000n); // rounded up; 0 for nobody
    if (tools === 0n) w0 = divNonNeg(w0 + 1n, 2n); // without tools, half as much (rounded up)
    const room = 2n * n.target.grain - qtyOf(view, id, 'grain') + need;
    const want = min(w0, max(0n, room)); // the granary cap
    let got = 0n;
    for (const field of fields) {
      if (got >= want) break;
      if (field.settlement !== settlement.settlementId) continue;
      const key = `${field.x},${field.y}`;
      const site = view.get('site', key) ?? field;
      const avail = availableStock(n, site, day);
      const q = min(want - got, avail);
      if (q < 1n) continue;
      view.put('site', key, { ...site, stock: toIntString(avail - q), asOfDay: toIntString(day) });
      got += q;
    }
    if (got > 0n) {
      setQty(view, id, 'grain', qtyOf(view, id, 'grain') + got);
      harvested += got;
    }
    // the tools of the work wear out (only if there were tools)
    if (tools >= 1n) {
      let toolAcc = BigInt(P.toolAcc) + count * n.toolWearPerMille;
      const k = min(divNonNeg(toolAcc, 1000n), tools);
      if (k > 0n) {
        setQty(view, id, 'tools', tools - k);
        const ledger = ledgerOf(view, 'tools');
        view.put('ledger', 'tools', { ...ledger, sinks: { ...ledger.sinks, wear: toIntString(BigInt(ledger.sinks.wear) + k) } });
      }
      toolAcc = min(toolAcc - k * 1000n, 999n);
      view.put('population', id, { ...P, toolAcc: toIntString(toolAcc) });
    }
  }
  if (harvested > 0n) {
    const ledger = ledgerOf(view, 'grain');
    view.put('ledger', 'grain', { ...ledger, sources: { ...ledger.sources, harvest: toIntString(BigInt(ledger.sources.harvest) + harvested) } });
  }
}

/**
 * One day of every settlement's background population (phase1-rules-m4 §6),
 * on the working copy: first every settlement's meal from its market's grain
 * (settlementId byte order), then, settlement by settlement in the same order,
 * death, birth and migration. Returns the grain eaten (for the ledger).
 */
function populationDay(view: WorkingCopy, reader: StateDraft, n: G2Numbers, day: bigint): bigint {
  const ids = reader.rows('settlement').map((s) => s.settlementId);
  const populationOf = (id: string): PopulationRow => {
    const row = view.get('population', id);
    if (row === undefined) throw new InvariantError(`settlement ${id} has no population row`);
    return row;
  };
  let eaten = 0n;
  // 1. meals: everybody counted before any migration of the day
  for (const id of ids) {
    const P = populationOf(id);
    const g = qtyOf(view, id, 'grain');
    const need = divNonNeg(BigInt(P.count) * n.grainPerMille + 999n, 1000n); // rounded up: one person needs at least 1
    const eat = min(need, g);
    if (eat > 0n) setQty(view, id, 'grain', g - eat);
    eaten += eat;
    view.put('population', id, { ...P, hungerDays: toIntString(eat < need ? BigInt(P.hungerDays) + 1n : 0n) });
  }
  // 2–4. death, birth, migration, one settlement at a time
  for (const id of ids) {
    const P = populationOf(id);
    let count = BigInt(P.count);
    const hungerDays = BigInt(P.hungerDays);
    let deaths = BigInt(P.deaths);
    let births = BigInt(P.births);
    let birthAcc = BigInt(P.birthAcc);
    let migratedOut = BigInt(P.migratedOut);
    if (hungerDays >= n.starveDays && count >= 1n) {
      const k = min(count, max(1n, divNonNeg(count * n.deathPerMille, 1000n)));
      count -= k;
      deaths += k;
    }
    if (hungerDays === 0n && day % n.birthEveryDays === 0n && count >= 1n) {
      // births per mille are carried over, so that a small population grows too; never beyond max
      birthAcc += count * n.birthPerMille;
      let b = min(divNonNeg(birthAcc, 1000n), n.popMax - count);
      birthAcc %= 1000n;
      // every birth needs woodPerBirth wood, built into homes (phase1-rules-m5 §4b); births without wood are lost
      if (n.woodPerBirth >= 1n) {
        const wood = qtyOf(view, id, 'wood');
        b = min(b, divNonNeg(wood, n.woodPerBirth));
        const used = b * n.woodPerBirth;
        if (used > 0n) {
          setQty(view, id, 'wood', wood - used);
          const ledger = ledgerOf(view, 'wood');
          view.put('ledger', 'wood', { ...ledger, sinks: { ...ledger.sinks, build: toIntString(BigInt(ledger.sinks.build) + used) } });
        }
      }
      count += b;
      births += b;
    }
    let target: { readonly id: string; readonly grain: bigint } | null = null;
    let m = 0n;
    if (hungerDays >= n.migrateDays) {
      m = divNonNeg(count * n.migratePerMille, 1000n);
      if (m >= 1n) {
        const own = qtyOf(view, id, 'grain');
        for (const other of ids) {
          if (other === id) continue;
          const grain = qtyOf(view, other, 'grain');
          // more grain than here; the most grain wins, then the first in settlementId byte order
          if (grain > own && (target === null || grain > target.grain)) target = { id: other, grain };
        }
      }
    }
    if (target !== null) {
      // never beyond the destination's max (phase1-rules-m4 §6.4)
      m = min(m, n.popMax - BigInt(populationOf(target.id).count));
      count -= m;
      migratedOut += m;
    }
    view.put('population', id, {
      ...P,
      count: toIntString(count),
      birthAcc: toIntString(birthAcc),
      births: toIntString(births),
      deaths: toIntString(deaths),
      migratedOut: toIntString(migratedOut),
    });
    if (target !== null) {
      const U = populationOf(target.id);
      view.put('population', target.id, {
        ...U,
        count: toIntString(BigInt(U.count) + m),
        migratedIn: toIntString(BigInt(U.migratedIn) + m),
      });
    }
  }
  return eaten;
}

/**
 * The rumour of a day (phase1-rules-m4 §7): for every ordered pair of distinct
 * settlements (host, about), in byte order, whose centres are joined over the
 * whole map in `dist` steps, every max(1, dist div cellsPerDay) days the board
 * of `host` gets `about`'s centre, current prices and depth, seen at T.
 */
function rumour(draft: StateDraft, n: G2Numbers, T: bigint, day: bigint): void {
  if (n.cellsPerDay === 0n) return; // the rumour is switched off (phase1-rules-m4 §2)
  const settlements = draft.rows('settlement');
  for (const host of settlements) {
    for (const about of settlements) {
      if (about.settlementId === host.settlementId) continue;
      const dist = mapSteps(draft, host, about);
      if (dist === null) continue;
      const interval = max(1n, divNonNeg(dist, n.cellsPerDay));
      if (day % interval !== 0n) continue;
      const market = draft.get('market', about.settlementId);
      if (market === undefined) throw new InvariantError(`settlement ${about.settlementId} has no market row`);
      const depth = marketDepth((r) => BigInt(draft.get('balance', [about.settlementId, r])?.qty ?? '0'), market.prices, n.bidPerMille, n.target);
      const board: BoardRow = {
        host: host.settlementId,
        about: about.settlementId,
        x: about.x,
        y: about.y,
        prices: { ...market.prices },
        bidDepth: depth.bidDepth,
        askDepth: depth.askDepth,
        seenAt: toIntString(T),
      };
      draft.put('board', [host.settlementId, about.settlementId], board);
    }
  }
}

/**
 * The highest price at which a market with `coin` can buy a shortfall of
 * `shortfall` (> 0) units at its bid (phase1-rules-m4 §8a):
 * max(priceMin, min(priceMax, (coin div shortfall) × 1000 div bidPerMille)).
 */
export function affordablePrice(n: Pick<G2Numbers, 'priceMin' | 'priceMax' | 'bidPerMille'>, coin: bigint, shortfall: bigint): bigint {
  const perUnit = divNonNeg(coin, shortfall);
  return max(n.priceMin, min(n.priceMax, divNonNeg(perUnit * 1000n, n.bidPerMille)));
}

/**
 * The daily price move of one resource (phase1-rules-m3 §6): with stock I,
 * target G and price p, up by max(1, p·(G − I) div 10G) below the target (at
 * most priceMax), down by max(1, p·(I − G) div 10G) above it (at least priceMin).
 */
export function adjustedPrice(n: Pick<G2Numbers, 'priceMin' | 'priceMax'>, p: bigint, I: bigint, G: bigint): bigint {
  if (I < G) {
    const step = divNonNeg(p * (G - I), 10n * G);
    const up = p + (step > 1n ? step : 1n);
    return up < n.priceMax ? up : n.priceMax;
  }
  if (I > G) {
    const step = divNonNeg(p * (I - G), 10n * G);
    const down = p - (step > 1n ? step : 1n);
    return down > n.priceMin ? down : n.priceMin;
  }
  return p;
}

/** The system jobs of tick T under r11: the daily job when T starts a day, else none. */
export function r11SystemJobsAt(env: G2Env, T: bigint): readonly SystemJob[] {
  return isDayStart(g2Numbers(env.params), T) ? [dailyJob(env, T)] : [];
}
