import { CanonError } from './value.ts';

export const INT64_MAX = 9223372036854775807n;
export const INT64_MIN = -9223372036854775808n;

const INT_RE = /^(0|[1-9][0-9]*)$/;
const SIGNED_RE = /^(0|-?[1-9][0-9]*)$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** IntString: ^(0|[1-9][0-9]*)$ within 0 .. 2^63-1. */
export function isIntString(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 19 || !INT_RE.test(v)) return false;
  return BigInt(v) <= INT64_MAX;
}

/** SignedIntString: ^(0|-?[1-9][0-9]*)$ within -2^63 .. 2^63-1 ("-0" is invalid). */
export function isSignedIntString(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 20 || !SIGNED_RE.test(v)) return false;
  const n = BigInt(v);
  return n >= INT64_MIN && n <= INT64_MAX;
}

/** Id: ^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$ (case-sensitive ASCII). */
export function isId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

/** Hex64: ^[0-9a-f]{64}$. */
export function isHex64(v: unknown): v is string {
  return typeof v === 'string' && HEX64_RE.test(v);
}

export function parseIntString(v: unknown): bigint {
  if (!isIntString(v)) throw new CanonError('BAD_INT', 'not an IntString (0 .. 2^63-1, canonical decimal)');
  return BigInt(v);
}

export function parseSignedIntString(v: unknown): bigint {
  if (!isSignedIntString(v)) throw new CanonError('BAD_INT', 'not a SignedIntString (-2^63 .. 2^63-1, canonical decimal)');
  return BigInt(v);
}

/** Range-checked conversion of an internal integer to an IntString. */
export function toIntString(n: bigint): string {
  if (n < 0n || n > INT64_MAX) throw new CanonError('BAD_INT', `value ${n.toString()} is outside 0 .. 2^63-1`);
  return n.toString();
}

/** Range-checked conversion of an internal integer to a SignedIntString. */
export function toSignedIntString(n: bigint): string {
  if (n < INT64_MIN || n > INT64_MAX) throw new CanonError('BAD_INT', `value ${n.toString()} is outside -2^63 .. 2^63-1`);
  return n.toString();
}

/**
 * Truncating division `a div b` of a non-negative integer by a positive one
 * (for these operands truncation and flooring agree). Binary long division on
 * BigInt shifts: the determinism fence bans the `/` operator in pure packages.
 * Throws RangeError when `a < 0` or `b <= 0`.
 */
export function divNonNeg(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) throw new RangeError('divNonNeg needs a >= 0 and b > 0');
  if (a < b) return 0n;
  let divisor = b;
  let bit = 1n;
  while (divisor << 1n <= a) {
    divisor <<= 1n;
    bit <<= 1n;
  }
  let quotient = 0n;
  let rest = a;
  while (bit > 0n) {
    if (rest >= divisor) {
      rest -= divisor;
      quotient |= bit;
    }
    divisor >>= 1n;
    bit >>= 1n;
  }
  return quotient;
}

/**
 * Non-negative remainder `a mod b` of a non-negative integer by a positive one.
 * Throws RangeError when `a < 0` or `b <= 0`.
 */
export function modNonNeg(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) throw new RangeError('modNonNeg needs a >= 0 and b > 0');
  return a % b;
}

export function assertId(v: unknown): string {
  if (!isId(v)) throw new CanonError('BAD_ID', 'not an Id');
  return v;
}

export function assertHex64(v: unknown): string {
  if (!isHex64(v)) throw new CanonError('BAD_HEX', 'not a Hex64');
  return v;
}
