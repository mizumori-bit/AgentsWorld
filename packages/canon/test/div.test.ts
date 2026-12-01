import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { divNonNeg, modNonNeg } from '../src/index.ts';

describe('divNonNeg / modNonNeg (integer division without the / operator)', () => {
  it('agrees with BigInt division and remainder on non-negative / positive operands', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 70n }), fc.bigInt({ min: 1n, max: 2n ** 40n }), (a, b) => {
        expect(divNonNeg(a, b)).toBe(a / b);
        expect(modNonNeg(a, b)).toBe(a % b);
        expect(divNonNeg(a, b) * b + modNonNeg(a, b)).toBe(a);
      }),
      { numRuns: 500, seed: 7 },
    );
    expect([divNonNeg(0n, 5n), divNonNeg(4n, 5n), divNonNeg(5n, 5n), divNonNeg(47n, 8n), divNonNeg(2n ** 63n - 1n, 1n)]).toEqual([0n, 0n, 1n, 5n, 2n ** 63n - 1n]);
  });

  it('refuses a negative dividend and a divisor <= 0', () => {
    expect(() => divNonNeg(-1n, 2n)).toThrow(RangeError);
    expect(() => divNonNeg(1n, 0n)).toThrow(RangeError);
    expect(() => divNonNeg(1n, -2n)).toThrow(RangeError);
    expect(() => modNonNeg(-1n, 2n)).toThrow(RangeError);
    expect(() => modNonNeg(1n, 0n)).toThrow(RangeError);
  });
});
