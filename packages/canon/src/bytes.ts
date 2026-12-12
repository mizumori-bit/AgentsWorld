// Byte-level helpers for speech (phase2-rules-m1 §6): canonical Base64 (RFC 4648 §4)
// and well-formed UTF-8 (Unicode Table 3-7). Plain integer arithmetic only.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const VALUE: ReadonlyMap<string, number> = (() => {
  const map = new Map<string, number>();
  for (let i = 0; i < ALPHABET.length; i++) map.set(ALPHABET.charAt(i), i);
  return map;
})();

function letter(sixBits: number): string {
  return ALPHABET.charAt(sixBits & 63);
}

/** RFC 4648 §4 Base64 of `bytes`: the standard alphabet, padded with "=", no line breaks. */
export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const v = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += letter(v >>> 18) + letter(v >>> 12) + letter(v >>> 6) + letter(v);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const v = (bytes[i] ?? 0) << 16;
    out += `${letter(v >>> 18)}${letter(v >>> 12)}==`;
  } else if (rest === 2) {
    const v = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8);
    out += `${letter(v >>> 18)}${letter(v >>> 12)}${letter(v >>> 6)}=`;
  }
  return out;
}

/**
 * Decode canonical Base64 (phase2-rules-m1 §6): RFC 4648 §4 with the standard
 * alphabet, "=" padding to a multiple of four characters, no whitespace or any
 * other character, and encoding the decoded bytes again gives exactly `text`
 * (so unused trailing bits are zero). Returns null for anything else.
 */
export function decodeBase64Canonical(text: string): Uint8Array | null {
  if (text.length % 4 !== 0) return null;
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const last = i + 4 === text.length;
    const c2 = text.charAt(i + 2);
    const c3 = text.charAt(i + 3);
    const pad = c3 !== '=' ? 0 : c2 === '=' ? 2 : 1;
    if (pad > 0 && !last) return null;
    const a = VALUE.get(text.charAt(i));
    const b = VALUE.get(text.charAt(i + 1));
    const c = pad === 2 ? 0 : VALUE.get(c2);
    const d = pad >= 1 ? 0 : VALUE.get(c3);
    if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
    const v = (a << 18) | (b << 12) | (c << 6) | d;
    out.push((v >>> 16) & 255);
    if (pad < 2) out.push((v >>> 8) & 255);
    if (pad < 1) out.push(v & 255);
  }
  const bytes = Uint8Array.from(out);
  return encodeBase64(bytes) === text ? bytes : null;
}

/** A byte in [lo, hi]. */
function within(b: number | undefined, lo: number, hi: number): boolean {
  return b !== undefined && b >= lo && b <= hi;
}

/**
 * True when `bytes` is well-formed UTF-8 (Unicode Table 3-7): no overlong
 * encoding, no surrogate code point (U+D800..U+DFFF), nothing above U+10FFFF,
 * no truncated sequence. The empty sequence is well-formed.
 */
export function isWellFormedUtf8(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    const b1 = bytes[i + 1];
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (!within(b1, 0x80, 0xbf)) return false;
      i += 2;
      continue;
    }
    const b2 = bytes[i + 2];
    if (b0 >= 0xe0 && b0 <= 0xef) {
      const lo = b0 === 0xe0 ? 0xa0 : 0x80;
      const hi = b0 === 0xed ? 0x9f : 0xbf;
      if (!within(b1, lo, hi) || !within(b2, 0x80, 0xbf)) return false;
      i += 3;
      continue;
    }
    const b3 = bytes[i + 3];
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      const lo = b0 === 0xf0 ? 0x90 : 0x80;
      const hi = b0 === 0xf4 ? 0x8f : 0xbf;
      if (!within(b1, lo, hi) || !within(b2, 0x80, 0xbf) || !within(b3, 0x80, 0xbf)) return false;
      i += 4;
      continue;
    }
    return false; // 0x80..0xC1 or 0xF5..0xFF cannot start a sequence
  }
  return true;
}
