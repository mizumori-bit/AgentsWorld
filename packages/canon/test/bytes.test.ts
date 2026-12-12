import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeBase64Canonical, encodeBase64, isWellFormedUtf8 } from '../src/index.ts';

const bytes = (...b: number[]): Uint8Array => Uint8Array.from(b);

describe('canonical Base64 (RFC 4648 §4, phase2-rules-m1 §6)', () => {
  it('encodes like the reference encoder, padded', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (b) => {
        expect(encodeBase64(b)).toBe(Buffer.from(b).toString('base64'));
      }),
    );
  });

  it('decodes what it encodes, and only that', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (b) => {
        expect(decodeBase64Canonical(encodeBase64(b))).toEqual(b);
      }),
    );
  });

  it('rejects every non-canonical spelling', () => {
    for (const text of [
      'aGk', // no padding
      'aGk==', // too much padding
      'aGk=aGk=', // padding inside
      'aG k=', // whitespace
      'aGk=\n',
      'aGl=', // non-zero trailing bits ("aGk=" is the canonical form of "hi")
      'aQ==x',
      'a-_=', // URL-safe alphabet
      '====',
      'a===',
      'é===',
    ]) {
      expect(decodeBase64Canonical(text), text).toBeNull();
    }
    expect(decodeBase64Canonical('aGk=')).toEqual(bytes(0x68, 0x69));
    expect(decodeBase64Canonical('')).toEqual(bytes());
  });

  it('agrees with a lenient decoder plus a round trip', () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom(...'ABCabc019+/=-_ '.split('')), maxLength: 16 }), (text) => {
        const lenient = Buffer.from(text, 'base64');
        const canonical = /^[A-Za-z0-9+/]*={0,2}$/.test(text) && lenient.toString('base64') === text;
        const decoded = decodeBase64Canonical(text);
        expect(decoded !== null).toBe(canonical);
        if (decoded !== null) expect(Buffer.from(decoded).equals(lenient)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('well-formed UTF-8 (Unicode Table 3-7)', () => {
  it('accepts the encoding of every well-formed string', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 16 }), (s) => {
        expect(isWellFormedUtf8(new TextEncoder().encode(s))).toBe(true);
      }),
    );
  });

  it('rejects overlongs, surrogates, values above U+10FFFF and truncations', () => {
    for (const b of [
      bytes(0xc0, 0x80), // overlong NUL
      bytes(0xc1, 0xbf),
      bytes(0xe0, 0x80, 0x80), // overlong
      bytes(0xe0, 0x9f, 0xbf),
      bytes(0xed, 0xa0, 0x80), // U+D800
      bytes(0xed, 0xbf, 0xbf), // U+DFFF
      bytes(0xf0, 0x80, 0x80, 0x80), // overlong
      bytes(0xf0, 0x8f, 0xbf, 0xbf),
      bytes(0xf4, 0x90, 0x80, 0x80), // U+110000
      bytes(0xf5, 0x80, 0x80, 0x80),
      bytes(0xff),
      bytes(0x80),
      bytes(0xe3, 0x81), // truncated
      bytes(0x61, 0xc3),
    ]) {
      expect(isWellFormedUtf8(b), [...b].map((x) => x.toString(16)).join(' ')).toBe(false);
    }
    for (const b of [bytes(), bytes(0x00), bytes(0xef, 0xbb, 0xbf), bytes(0xed, 0x9f, 0xbf), bytes(0xf4, 0x8f, 0xbf, 0xbf), bytes(0xee, 0x80, 0x80)]) {
      expect(isWellFormedUtf8(b)).toBe(true);
    }
  });

  it('agrees with a fatal TextDecoder on random bytes', () => {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 12 }), (b) => {
        let ok = true;
        try {
          decoder.decode(b);
        } catch {
          ok = false;
        }
        expect(isWellFormedUtf8(b)).toBe(ok);
      }),
      { numRuns: 5000 },
    );
  });
});
