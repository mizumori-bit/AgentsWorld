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

/**
 * Byte length of external input as it arrives on the wire: the length of a
 * byte array, or the UTF-8 length of a string (a lone surrogate counts as the
 * 3 bytes of U+FFFD; such input is rejected by the strict parser anyway).
 */
export function rawByteLength(input: Uint8Array | string): bigint {
  if (typeof input !== 'string') return BigInt(input.length);
  let n = 0n;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c < 0x80) n += 1n;
    else if (c < 0x800) n += 2n;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < input.length) {
      const d = input.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4n;
        i++;
      } else n += 3n;
    } else n += 3n;
  }
  return n;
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
