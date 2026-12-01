/**
 * C1 value domain (profile §1.1): null | boolean | string | array | object.
 * JSON numbers are outside the domain.
 */
export type CValue = null | boolean | string | readonly CValue[] | CObject;
export type CObject = { readonly [key: string]: CValue };

export type CanonErrorCode =
  | 'INVALID_UTF8'
  | 'BOM'
  | 'SYNTAX'
  | 'NUMBER_TOKEN'
  | 'DUPLICATE_KEY'
  | 'BAD_KEY'
  | 'LONE_SURROGATE'
  | 'NOT_NFC'
  | 'TOO_DEEP'
  | 'NOT_C1_VALUE'
  | 'BAD_INT'
  | 'BAD_ID'
  | 'BAD_HEX';

/** Raised for any input that is outside the C1 domain or fails strict parsing. */
export class CanonError extends Error {
  readonly code: CanonErrorCode;
  readonly offset: number | null;

  constructor(code: CanonErrorCode, message: string, offset: number | null = null) {
    super(offset === null ? `${code}: ${message}` : `${code}: ${message} (at ${String(offset)})`);
    this.name = 'CanonError';
    this.code = code;
    this.offset = offset;
  }
}

// eslint-disable-next-line no-control-regex -- the whole ASCII range, control characters included
const ASCII_RE = /^[\x00-\x7f]*$/;

/** True when the UTF-16 string contains no lone surrogate code units. */
export function isWellFormedUnicode(s: string): boolean {
  if (ASCII_RE.test(s)) return true;
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c >= 0xdc00) return false; // low surrogate without a preceding high surrogate
    if (i + 1 >= n) return false;
    const d = s.charCodeAt(i + 1);
    if (d < 0xdc00 || d > 0xdfff) return false;
    i++;
  }
  return true;
}

/** True when the string is in Unicode Normalization Form C. */
export function isNfc(s: string): boolean {
  // ASCII-only text is always in NFC; this is the common case for ids, digits and digests
  return ASCII_RE.test(s) || s.normalize('NFC') === s;
}

const KEY_RE = /^[\x20-\x7e]+$/;

/** Object keys: printable ASCII (0x20..0x7E), at least one character. */
export function isValidKey(k: string): boolean {
  return KEY_RE.test(k);
}

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;

/**
 * True when every character of `s` is printable ASCII (0x20..0x7E); the empty
 * string qualifies. Control characters (including U+007F) and every non-ASCII
 * character fail.
 */
export function isPrintableAscii(s: string): boolean {
  return PRINTABLE_ASCII_RE.test(s);
}

/**
 * UTF-8 length of `input` in plain numbers, stopping as soon as it exceeds
 * `stopAbove` (the returned value is then some number > stopAbove, not the
 * full length). A lone surrogate counts as the 3 bytes of U+FFFD.
 */
function utf8Length(input: string, stopAbove: number): number {
  const end = input.length;
  let n = 0;
  for (let i = 0; i < end; i++) {
    const c = input.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) {
      const d = input.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
    if (n > stopAbove) return n;
  }
  return n;
}

/** 2^53 - 1: above any byte length a string can have, and still exact as a number. */
const NO_STOP = 9007199254740991;

const DECIMAL_DIGITS = '0123456789';

/**
 * A bigint in 0 ..= 2^53 - 1 as the exactly equal number. (The determinism
 * fence keeps the `Number` global out of this package; every intermediate
 * value here is at most `v`, so the conversion is exact.)
 */
function exactNumber(v: bigint): number {
  if (v < 0n || v > 9007199254740991n) throw new RangeError('value outside the exact integer range of a number');
  let n = 0;
  for (const digit of v.toString()) n = n * 10 + DECIMAL_DIGITS.indexOf(digit);
  return n;
}

/**
 * Byte length of external input as it arrives on the wire: the length of a
 * byte array, or the UTF-8 length of a string. A lone surrogate counts as the
 * 3 bytes of U+FFFD, which is what an encoder (TextEncoder, Buffer) writes for
 * it; such input is rejected by the strict parser anyway.
 */
export function rawByteLength(input: Uint8Array | string): bigint {
  if (typeof input !== 'string') return BigInt(input.length);
  return BigInt(utf8Length(input, NO_STOP));
}

/**
 * `rawByteLength(input) > cap`, without measuring more than needed: constant
 * time for byte arrays, for strings with more UTF-16 units than `cap` (every
 * unit is at least one byte) and for strings of at most cap/3 units (no unit
 * is more than three bytes); otherwise one pass that stops as soon as the cap
 * is exceeded. Lone surrogates count as in `rawByteLength`. `cap` is an
 * integer; a negative cap is exceeded by every input.
 */
export function rawByteLengthExceeds(input: Uint8Array | string, cap: bigint | number): boolean {
  const limit = typeof cap === 'bigint' ? cap : BigInt(cap); // BigInt(non-integer) throws RangeError
  const units = BigInt(input.length);
  if (typeof input !== 'string' || units > limit) return units > limit;
  if (units * 3n <= limit) return false;
  // here length <= limit < 3 * length, so the limit is exact as a number
  const stop = exactNumber(limit);
  return utf8Length(input, stop) > stop;
}

/**
 * Compare two strings by the unsigned byte order of their UTF-8 encodings.
 * (Equivalent to code point order; differs from UTF-16 code unit order only
 * where surrogates meet U+E000..U+FFFF.)
 */
export function compareUtf8(a: string, b: string): -1 | 0 | 1 {
  const n = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xs = x >= 0xd800 && x <= 0xdfff;
    const ys = y >= 0xd800 && y <= 0xdfff;
    if (xs !== ys) return xs ? 1 : -1; // a surrogate stands for a code point >= U+10000
    return x < y ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}
