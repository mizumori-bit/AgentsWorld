// Integer statistics for the monitor (phase1-observation §2): every value is a BigInt,
// every result an IntString. No floating point anywhere (determinism fence).
import { divNonNeg } from '@mw/canon';

/** Minimum, median, maximum and Gini coefficient (per mille) of a list of non-negative integers. */
export type Distribution = {
  readonly count: string;
  readonly min: string;
  /** The lower median: the element at index (n - 1) div 2 of the ascending list. */
  readonly median: string;
  readonly max: string;
  readonly sum: string;
  /** Gini coefficient x 1000, rounded down; 0 for an empty list or a zero sum. */
  readonly giniPerMille: string;
};

function ascending(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The distribution of `values`. The Gini coefficient of the ascending list x_1..x_n is
 * G = 2 Σ i·x_i / (n Σ x) − (n + 1) / n; reported as floor(1000 G) with integer arithmetic.
 */
export function distribution(values: readonly bigint[]): Distribution {
  const xs = [...values].sort(ascending);
  const n = BigInt(xs.length);
  if (n === 0n) return { count: '0', min: '0', median: '0', max: '0', sum: '0', giniPerMille: '0' };
  let sum = 0n;
  let weighted = 0n;
  xs.forEach((x, i) => {
    sum += x;
    weighted += BigInt(i + 1) * x;
  });
  const numerator = 2000n * weighted - 1000n * (n + 1n) * sum;
  const gini = sum === 0n || numerator <= 0n ? 0n : divNonNeg(numerator, n * sum);
  const median = xs[(xs.length - 1) >> 1] ?? 0n;
  return {
    count: n.toString(),
    min: (xs[0] ?? 0n).toString(),
    median: median.toString(),
    max: (xs[xs.length - 1] ?? 0n).toString(),
    sum: sum.toString(),
    giniPerMille: gini.toString(),
  };
}

/** BigInt of an IntString row field; 0 for anything else (rows of a well-formed world are always IntStrings). */
export function int(v: unknown): bigint {
  return typeof v === 'string' && /^(0|-?[1-9][0-9]*)$/.test(v) ? BigInt(v) : 0n;
}
