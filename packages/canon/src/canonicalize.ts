import { createHash } from 'node:crypto';
import { CanonError, isNfc, isValidKey, isWellFormedUnicode } from './value.ts';

// eslint-disable-next-line no-control-regex -- C1 escapes exactly these control characters
const NEEDS_ESCAPE = /["\\\u0000-\u001f]/;
const HEX = '0123456789abcdef';

/**
 * Serialize one string exactly like ECMAScript JSON.stringify does for
 * well-formed strings (profile §1.3). The caller guarantees well-formedness.
 */
export function quoteString(s: string): string {
  if (!NEEDS_ESCAPE.test(s)) return `"${s}"`;
  let out = '"';
  let segStart = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let esc: string;
    if (c === 0x22) esc = '\\"';
    else if (c === 0x5c) esc = '\\\\';
    else if (c >= 0x20) continue;
    else if (c === 0x08) esc = '\\b';
    else if (c === 0x09) esc = '\\t';
    else if (c === 0x0a) esc = '\\n';
    else if (c === 0x0c) esc = '\\f';
    else if (c === 0x0d) esc = '\\r';
    else esc = `\\u00${HEX.charAt(c >> 4)}${HEX.charAt(c & 0xf)}`;
    out += s.slice(segStart, i) + esc;
    segStart = i + 1;
  }
  return `${out}${s.slice(segStart)}"`;
}

function write(v: unknown, path: string): string {
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'string') {
    if (!isWellFormedUnicode(v)) throw new CanonError('LONE_SURROGATE', `lone surrogate in string at ${path}`);
    if (!isNfc(v)) throw new CanonError('NOT_NFC', `string is not NFC at ${path}`);
    return quoteString(v);
  }
  if (Array.isArray(v)) {
    let out = '[';
    for (let i = 0; i < v.length; i++) {
      if (i > 0) out += ',';
      out += write(v[i], `${path}[${String(i)}]`);
    }
    return `${out}]`;
  }
  if (typeof v === 'object') {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonError('NOT_C1_VALUE', `only plain objects are C1 values (at ${path})`);
    }
    if (Object.getOwnPropertySymbols(v).length > 0) {
      throw new CanonError('NOT_C1_VALUE', `symbol keys are not allowed (at ${path})`);
    }
    const rec = v as Record<string, unknown>;
    const keys = Object.keys(rec);
    for (const k of keys) {
      if (!isValidKey(k)) throw new CanonError('BAD_KEY', `key must be non-empty printable ASCII (at ${path})`);
    }
    // keys are ASCII, so UTF-16 code unit order equals UTF-8 byte order
    keys.sort();
    let out = '{';
    let first = true;
    for (const k of keys) {
      if (!first) out += ',';
      first = false;
      out += `${quoteString(k)}:${write(rec[k], `${path}.${k}`)}`;
    }
    return `${out}}`;
  }
  throw new CanonError('NOT_C1_VALUE', `${typeof v} is outside the C1 value domain (at ${path})`);
}

/**
 * C1(v): canonical JSON text (RFC 8785 restricted to the C1 domain).
 * Throws CanonError for numbers, undefined, non-plain objects, bad keys,
 * lone surrogates and non-NFC strings.
 */
export function canonicalize(v: unknown): string {
  return write(v, '$');
}

/** C1(v) as UTF-8 bytes. */
export function canonicalBytes(v: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(v));
}

/** Lowercase hex SHA-256 of bytes, or of the UTF-8 encoding of a string. */
export function sha256Hex(data: Uint8Array | string): string {
  const h = createHash('sha256');
  if (typeof data === 'string') h.update(data, 'utf8');
  else h.update(data);
  return h.digest('hex');
}

/** H(domain, item1, …, itemN) = lowercase_hex(SHA-256(C1([domain, item1, …, itemN]))). */
export function H(domain: string, ...items: readonly unknown[]): string {
  return sha256Hex(canonicalize([domain, ...items]));
}
