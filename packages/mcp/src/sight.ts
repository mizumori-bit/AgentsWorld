// Other bodies in sight (phase2-trial-1 §3.2): the persons a body sees around it, added to its
// `observe` answer. Read-side only: it is computed here, for the Muse's answer, from a read-only
// view of the world's database — nothing in the world (and no NPC's decision) ever sees it.
//
// The perception comes from the writer's state at tick T; the bodies are read from the committed
// rows. Both describe the same boundary only if the database is at T too, so the caller compares
// the ticks and asks again when a tick committed in between (`null`).
import { openReader } from '@mw/store-sqlite';
import type { WorldReader } from '@mw/store-sqlite';

/** Another body within sight: its actor and where it stands. */
export type BodyInSight = { readonly actorId: string; readonly x: string; readonly y: string };

export interface Sight {
  /**
   * The other persons (kind person, status active, with a body) within Chebyshev distance `radius`
   * of `observerId`'s body at tick `tick`, in actorId byte order, without the observer. Null when
   * the committed world is not at `tick` (or the observer has no body there).
   */
  bodiesNear(observerId: string, tick: string, radius: bigint): readonly BodyInSight[] | null;
  close(): void;
}

/** No sight at all (a gateway without a world directory, as in unit tests). */
export const NO_SIGHT: Sight = { bodiesNear: () => [], close: () => undefined };

function abs(v: bigint): bigint {
  return v < 0n ? -v : v;
}

/** Sight read from the world's database in `dir` (a read-only connection, opened on first use). */
export class WorldSight implements Sight {
  readonly #dir: string;
  #reader: WorldReader | null = null;

  constructor(dir: string) {
    this.#dir = dir;
  }

  bodiesNear(observerId: string, tick: string, radius: bigint): readonly BodyInSight[] | null {
    this.#reader ??= openReader(this.#dir);
    return this.#reader.withReadSnapshot((view) => {
      if (view.get('clock', 'clock')?.tick !== tick) return null;
      const me = view.get('body', observerId);
      if (me === undefined) return null;
      const mx = BigInt(me.x);
      const my = BigInt(me.y);
      const out: BodyInSight[] = [];
      for (const { row } of view.rows('body')) {
        if (row.actorId === observerId) continue;
        if (abs(BigInt(row.x) - mx) > radius || abs(BigInt(row.y) - my) > radius) continue;
        const actor = view.get('actor', row.actorId);
        if (actor?.kind !== 'person' || actor.status !== 'active') continue;
        out.push({ actorId: row.actorId, x: row.x, y: row.y });
      }
      return out.sort((a, b) => Buffer.compare(Buffer.from(a.actorId, 'utf8'), Buffer.from(b.actorId, 'utf8')));
    });
  }

  close(): void {
    this.#reader?.close();
    this.#reader = null;
  }
}
