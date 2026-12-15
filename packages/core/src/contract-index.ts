import { compareUtf8 } from '@mw/canon';
import type { Row } from './types.ts';

// The derived contract indexes of a state (phase3-rules-m1b §7, implementation notes; outside the hash domain):
// when each live contract next needs the contract phase, and which contracts each body is party to. Pure
// functions of the contract rows, so that a state rebuilt from its rows has the same indexes.

/** A live contract and the first tick at which the contract phase may change it (0n: the next tick). */
export type ScheduleEntry = { readonly due: bigint; readonly id: string };

const ASAP = 0n;

function strings(v: unknown): readonly string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v) : [];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/** True for a contract row the contract phase still looks at (status offered or active, string key). */
export function isLiveContract(key: unknown, row: Row): key is string {
  const status = row['status'];
  return typeof key === 'string' && (status === 'offered' || status === 'active');
}

/**
 * The first tick T at which step a–g of phase3-rules-m1 §5.3 (as changed by phase3-rules-m1b §3, §4) can change
 * the live contract `row`, given that it was looked at (or written) at every earlier tick where that was so:
 *  - offered: a withdrawal or every acceptance acts at once; otherwise it expires at acceptBy + 1;
 *  - active: a pending fulfil, a withdrawal of every party, or no term open or granted acts at once; otherwise
 *    the earliest date of an open dated pay (activeTick + after), an open delivery's deadline (activeTick +
 *    within), an open grant or teach term (activeTick + after, phase3-rules-m3 §10) or a granted one's end
 *    (activeTick + until).
 * null when nothing can change it until a party acts (its open pays wait on deliveries without a deadline, which
 * the rules never make). A row the rules could not have written is looked at at once (0n).
 */
export function contractDueOf(row: Row): bigint | null {
  try {
    const parties = strings(row['parties']);
    const withdraw = strings(row['withdraw']);
    if (row['status'] === 'offered') {
      if (withdraw.length > 0 || sameSet(strings(row['accepted']), parties)) return ASAP;
      return BigInt(row['acceptBy'] as string) + 1n;
    }
    if (strings(row['fulfil']).length > 0 || (withdraw.length > 0 && sameSet(withdraw, parties))) return ASAP;
    const states = strings(row['termState']);
    if (states.every((s) => s !== 'open' && s !== 'granted')) return ASAP;
    const active = BigInt(row['activeTick'] as string);
    const terms = row['terms'] as readonly Record<string, unknown>[];
    let due: bigint | null = null;
    const at = (d: unknown): void => {
      const t = active + BigInt(d as string);
      if (due === null || t < due) due = t;
    };
    terms.forEach((t, i) => {
      const s = states[i];
      if (s === 'open') {
        if (t['kind'] === 'deliver') at(t['within']);
        else if (t['kind'] === 'grant' || t['kind'] === 'teach') at(t['after']);
        else if (t['kind'] === 'pay' && t['onDelivery'] === null && (t['onBreach'] ?? null) === null) at(t['after']);
      } else if (s === 'granted' && t['kind'] === 'grant') at(t['until']);
    });
    return due;
  } catch {
    return ASAP;
  }
}

function compareEntry(a: ScheduleEntry, b: ScheduleEntry): number {
  if (a.due !== b.due) return a.due < b.due ? -1 : 1;
  return compareUtf8(a.id, b.id);
}

/** Insert or remove an entry of a schedule ordered by (due, id). */
export function scheduleToggle(list: ScheduleEntry[], entry: ScheduleEntry, present: boolean): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = list[mid];
    if (e !== undefined && compareEntry(e, entry) < 0) lo = mid + 1;
    else hi = mid;
  }
  const at = list[lo];
  const found = at !== undefined && at.due === entry.due && at.id === entry.id;
  if (present && !found) list.splice(lo, 0, entry);
  if (!present && found) list.splice(lo, 1);
}

/** The ids of a schedule due at or before T, in byte order. */
export function dueIds(list: readonly ScheduleEntry[], T: bigint): string[] {
  const out: string[] = [];
  for (const e of list) {
    if (e.due > T) break;
    out.push(e.id);
  }
  return out.sort(compareUtf8);
}

/** Insert or remove `id` in the byte-ordered list of `key` in `map` (lists are replaced, never mutated). */
export function listMapToggle(map: Map<string, readonly string[]>, key: string, id: string, present: boolean): void {
  const list = [...(map.get(key) ?? [])];
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = list[mid];
    if (e !== undefined && compareUtf8(e, id) < 0) lo = mid + 1;
    else hi = mid;
  }
  const found = list[lo] === id;
  if (present === found) return;
  if (present) list.splice(lo, 0, id);
  else list.splice(lo, 1);
  if (list.length === 0) map.delete(key);
  else map.set(key, Object.freeze(list));
}

/** The parties of a contract row, deduplicated (a forged row may repeat one). */
export function partiesOf(row: Row): readonly string[] {
  return [...new Set(strings(row['parties']))];
}

/** The owner of a muse row with a string key, or undefined. */
export function museOwnerOf(key: unknown, row: Row): string | undefined {
  const owner = row['owner'];
  return typeof key === 'string' && typeof owner === 'string' ? owner : undefined;
}
