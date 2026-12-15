import type { ScheduleEntry } from './contract-index.ts';
import type { Key, Row } from './types.ts';

// The derived research indexes of a state (phase3-rules-m3 §7, §8; outside the hash domain): which proposals are
// under review and when each is decided, and the finding, invention and know rows of each body. Pure functions of
// the rows, so that a state rebuilt from its rows has the same indexes.

/**
 * The tick an invention row under review is decided at (its decideTick; 0n when the row is not one the rules could
 * have written, so that it is looked at at once), or null when the row is not under review.
 */
export function reviewDueOf(key: Key, row: Row): bigint | null {
  if (typeof key !== 'string' || row['status'] !== 'reviewing') return null;
  const due = row['decideTick'];
  try {
    return typeof due === 'string' ? BigInt(due) : 0n;
  } catch {
    return 0n;
  }
}

/** The proposing body of an invention row, or undefined. */
export function inventionActorOf(key: Key, row: Row): string | undefined {
  const actor = row['actor'];
  return typeof key === 'string' && typeof actor === 'string' ? actor : undefined;
}

/** The two parts of a key [actorId, id] (finding and know rows), or undefined. */
export function pairOf(key: Key): readonly [string, string] | undefined {
  if (typeof key === 'string' || key.length !== 2) return undefined;
  const [a, b] = key;
  return a === undefined || b === undefined ? undefined : [a, b];
}

/** The ids of a schedule ordered by (due, id) that are due at or before T, in that order. */
export function dueInOrder(list: readonly ScheduleEntry[], T: bigint): string[] {
  const out: string[] = [];
  for (const e of list) {
    if (e.due > T) break;
    out.push(e.id);
  }
  return out;
}
