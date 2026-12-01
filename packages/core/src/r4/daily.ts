import { toIntString } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import { g2Numbers } from '../g2/params.ts';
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
    },
  };
}

/** The system jobs of tick T under r4: the daily job when T starts a day, else none. */
export function r4SystemJobsAt(env: G2Env, T: bigint): readonly SystemJob[] {
  return isDayStart(g2Numbers(env.params), T) ? [dailyJob(env, T)] : [];
}
