import { divNonNeg } from '@mw/canon';
import { InvariantError } from '../errors.ts';
import type { G2Numbers } from '../g2/params.ts';
import type { SiteRow } from '../types.ts';

// The calendar (phase1-rules-m1 §4) and lazily evaluated natural stock (§5).

/** day(T) = T div ticksPerDay. */
export function dayOf(n: G2Numbers, T: bigint): bigint {
  return divNonNeg(T, n.ticksPerDay);
}

/** season(d) = (d mod daysPerYear) div daysPerSeason. */
export function seasonOf(n: G2Numbers, d: bigint): bigint {
  return divNonNeg(d % n.daysPerYear, n.daysPerSeason);
}

/** Tick T starts a day when T >= 1 and T mod ticksPerDay == 0; that day is day(T). */
export function isDayStart(n: G2Numbers, T: bigint): boolean {
  return T >= 1n && T % n.ticksPerDay === 0n;
}

/** Number of growing days d with 0 <= d < m, for 0 <= m <= daysPerYear (within one year). */
function growingDaysBelow(n: G2Numbers, m: bigint): bigint {
  let total = 0n;
  for (const s of n.growingSeasons) {
    const begin = s * n.daysPerSeason;
    if (m <= begin) continue;
    const span = m - begin;
    total += span < n.daysPerSeason ? span : n.daysPerSeason;
  }
  return total;
}

/** Number of growing days d with 0 <= d < m (m >= 0), by whole years plus the rest. */
function growingDaysBefore(n: G2Numbers, m: bigint): bigint {
  const perYear = BigInt(n.growingSeasons.length) * n.daysPerSeason;
  return divNonNeg(m, n.daysPerYear) * perYear + growingDaysBelow(n, m % n.daysPerYear);
}

/**
 * G(a, b) for a <= b: the number of days d with a < d <= b whose season is a
 * growing season (phase1-rules-m1 §4), counted over whole years and a rest.
 */
export function growingDays(n: G2Numbers, a: bigint, b: bigint): bigint {
  if (a < 0n || b < a) throw new InvariantError(`growing days need 0 <= a <= b (a=${a.toString()}, b=${b.toString()})`);
  return growingDaysBefore(n, b + 1n) - growingDaysBefore(n, a + 1n);
}

/**
 * The actual stock of a site on day `day` (phase1-rules-m1 §5): fields grow by
 * fieldGrowth per growing day, woodlots by timberGrowth per day, each up to
 * its cap (a stock already at or above the cap stays as it is); mines do not grow.
 */
export function availableStock(n: G2Numbers, site: SiteRow, day: bigint): bigint {
  const stock = BigInt(site.stock);
  const asOfDay = BigInt(site.asOfDay);
  if (day < asOfDay) throw new InvariantError(`site ${site.x},${site.y} was settled on a later day`);
  switch (site.kind) {
    case 'field': {
      if (stock >= n.fieldCap) return stock;
      const grown = stock + n.fieldGrowth * growingDays(n, asOfDay, day);
      return grown < n.fieldCap ? grown : n.fieldCap;
    }
    case 'woodlot': {
      if (stock >= n.timberCap) return stock;
      const grown = stock + n.timberGrowth * (day - asOfDay);
      return grown < n.timberCap ? grown : n.timberCap;
    }
    case 'mine':
      return stock;
    default:
      throw new InvariantError(`site ${site.x},${site.y} has an unknown kind`);
  }
}
