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
 * (phase1-rules-m1 §7): every active person, in actorId byte order, eats one
 * grain if it has one (grain - 1, ledger grain sinks.eat + 1, hunger 0);
 * otherwise its hunger rises by one, up to hungerMax.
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
        if (grain >= 1n) {
          setQty(view, actor.actorId, 'grain', grain - 1n);
          eaten += 1n;
          view.put('vital', actor.actorId, { ...vital, hunger: '0' });
        } else {
          const hunger = BigInt(vital.hunger) + 1n;
          view.put('vital', actor.actorId, { ...vital, hunger: toIntString(hunger < n.hungerMax ? hunger : n.hungerMax) });
        }
      }
      if (eaten > 0n) {
        const ledger = ledgerOf(view, 'grain');
        view.put('ledger', 'grain', { ...ledger, sinks: { ...ledger.sinks, eat: toIntString(BigInt(ledger.sinks.eat) + eaten) } });
      }
    },
  };
}

/** The system jobs of tick T under r3: the daily job when T starts a day, else none. */
export function r3SystemJobsAt(env: G2Env, T: bigint): readonly SystemJob[] {
  return isDayStart(g2Numbers(env.params), T) ? [dailyJob(env, T)] : [];
}
