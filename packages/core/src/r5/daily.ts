import { divNonNeg, toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { TRADED, g2Numbers } from '../g2/params.ts';
import type { G2Numbers } from '../g2/params.ts';
import type { SystemJob } from '../r2/tick.ts';
import type { G2Env } from '../types.ts';
import { dayOf, isDayStart } from './calendar.ts';
import { ledgerOf, qtyOf, setQty } from './ops.ts';

/** jobId of the daily system job of day d (phase1-rules-m1 §7). */
export function dailyJobId(day: bigint): string {
  return `sys/day/${day.toString()}`;
}

/**
 * The daily system job `sys/day/<day(T)>` of a day-start tick T
 * (phase1-rules-m1 §7, phase1-rules-m2 §4): every active person, in actorId
 * byte order, eats one grain if it has one (grain - 1, ledger grain
 * sinks.eat + 1, hunger 0); otherwise its hunger rises by one, up to
 * hungerMax. Then its fatigue falls by fatigueRecovery, down to 0.
 * Then (phase1-rules-m3 §6) every settlement's prices move towards their
 * targets, in the same delta.
 */
export function dailyJob(env: G2Env, T: bigint): SystemJob {
  const n = g2Numbers(env.params);
  return {
    jobId: dailyJobId(dayOf(n, T)),
    run: (view, reader) => {
      let eaten = 0n;
      // rows come in C1(key) byte order, which for actor ids (Ids) is their byte order
      for (const actor of reader.rows('actor')) {
        if (actor.kind !== 'person' || actor.status !== 'active') continue;
        const vital = view.get('vital', actor.actorId);
        if (vital === undefined) throw new InvariantError(`person ${actor.actorId} has no vital row`);
        const grain = qtyOf(view, actor.actorId, 'grain');
        let hunger: bigint;
        if (grain >= 1n) {
          setQty(view, actor.actorId, 'grain', grain - 1n);
          eaten += 1n;
          hunger = 0n;
        } else {
          const hungrier = BigInt(vital.hunger) + 1n;
          hunger = hungrier < n.hungerMax ? hungrier : n.hungerMax;
        }
        const tired = BigInt(vital.fatigue) - n.fatigueRecovery;
        view.put('vital', actor.actorId, { ...vital, hunger: toIntString(hunger), fatigue: toIntString(tired > 0n ? tired : 0n) });
      }
      if (eaten > 0n) {
        const ledger = ledgerOf(view, 'grain');
        view.put('ledger', 'grain', { ...ledger, sinks: { ...ledger.sinks, eat: toIntString(BigInt(ledger.sinks.eat) + eaten) } });
      }
      // the daily price adjustment, settlements in settlementId byte order, resources grain, ore, tools, wood
      for (const settlement of reader.rows('settlement')) {
        const market = view.get('market', settlement.settlementId);
        if (market === undefined) throw new InvariantError(`settlement ${settlement.settlementId} has no market row`);
        const prices = { ...market.prices };
        for (const r of TRADED) prices[r] = toIntString(adjustedPrice(n, BigInt(market.prices[r]), qtyOf(view, settlement.settlementId, r), n.target[r]));
        view.put('market', settlement.settlementId, { ...market, prices });
      }
    },
  };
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

/** The system jobs of tick T under r5: the daily job when T starts a day, else none. */
export function r5SystemJobsAt(env: G2Env, T: bigint): readonly SystemJob[] {
  return isDayStart(g2Numbers(env.params), T) ? [dailyJob(env, T)] : [];
}
