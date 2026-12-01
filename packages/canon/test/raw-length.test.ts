import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isPrintableAscii, rawByteLength, rawByteLengthExceeds } from '../src/index.ts';

describe('rawByteLength: size of external input on the wire', () => {
  const cp = (n: number): string => String.fromCodePoint(n);

  it('is the length of a byte array', () => {
    expect(rawByteLength(new Uint8Array(0))).toBe(0n);
    expect(rawByteLength(Uint8Array.from([0xff, 0xfe, 0x00]))).toBe(3n); // counted even when it is not UTF-8
  });

  it('is the UTF-8 length of a string', () => {
    expect(rawByteLength('')).toBe(0n);
    expect(rawByteLength('abc')).toBe(3n);
    expect(rawByteLength(cp(0x7f))).toBe(1n);
    expect(rawByteLength(cp(0x80))).toBe(2n);
    expect(rawByteLength(cp(0x7ff))).toBe(2n);
    expect(rawByteLength(cp(0x800))).toBe(3n);
    expect(rawByteLength(cp(0xffff))).toBe(3n);
    expect(rawByteLength(cp(0x10000))).toBe(4n);
    expect(rawByteLength(cp(0x10ffff))).toBe(4n);
    expect(rawByteLength(`a${cp(0xe9)}${cp(0x3042)}${cp(0x1f600)}`)).toBe(10n);
  });

  it('counts a lone surrogate as the 3 bytes of U+FFFD, like an encoder would', () => {
    const high = String.fromCharCode(0xd83d);
    const low = String.fromCharCode(0xde00);
    expect(rawByteLength(high)).toBe(3n);
    expect(rawByteLength(low)).toBe(3n);
    expect(rawByteLength(`${low}${high}`)).toBe(6n);
    expect(rawByteLength(`${high}x`)).toBe(4n);
    expect(rawByteLength(`${high}${low}`)).toBe(4n); // a proper pair
  });

  it('property: equals the length of the encoded bytes for any string, well-formed or not', () => {
    const unit = fc.oneof(fc.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n)), fc.string({ unit: 'grapheme', maxLength: 2 }));
    fc.assert(
      fc.property(fc.array(unit, { maxLength: 12 }), (parts) => {
        const s = parts.join('');
        expect(rawByteLength(s)).toBe(BigInt(new TextEncoder().encode(s).length));
        expect(rawByteLength(new TextEncoder().encode(s))).toBe(BigInt(Buffer.byteLength(s, 'utf8')));
      }),
      { numRuns: 500 },
    );
  });
});

describe('rawByteLengthExceeds: the size cap without measuring more than needed', () => {
  const cp = (n: number): string => String.fromCodePoint(n);
  const high = String.fromCharCode(0xd83d);
  const low = String.fromCharCode(0xde00);

  it('is exactly rawByteLength(input) > cap at and around the boundary', () => {
    for (const s of ['', 'a', 'abc', cp(0xe9), cp(0x3042).repeat(3), `a${cp(0x1f600)}b`, high, `${high}${low}`, `x${low}${high}y`]) {
      const n = rawByteLength(s);
      for (const cap of [n - 2n, n - 1n, n, n + 1n, n * 3n]) {
        expect(rawByteLengthExceeds(s, cap), `${JSON.stringify(s)} vs ${String(cap)}`).toBe(n > cap);
        expect(rawByteLengthExceeds(new TextEncoder().encode(s), cap)).toBe(BigInt(new TextEncoder().encode(s).length) > cap);
      }
    }
  });

  it('accepts the cap as a bigint or an integer number; a negative cap is exceeded by everything', () => {
    expect(rawByteLengthExceeds('abc', 3)).toBe(false);
    expect(rawByteLengthExceeds('abc', 2)).toBe(true);
    expect(rawByteLengthExceeds('', 0n)).toBe(false);
    expect(rawByteLengthExceeds('', -1n)).toBe(true);
    expect(rawByteLengthExceeds(new Uint8Array(0), -1)).toBe(true);
    expect(rawByteLengthExceeds('abc', 2n ** 70n)).toBe(false);
    expect(() => rawByteLengthExceeds('abc', 1.5)).toThrow(RangeError);
  });

  it('a lone surrogate counts 3 bytes (U+FFFD), a proper pair 4', () => {
    expect(rawByteLengthExceeds(high, 2n)).toBe(true);
    expect(rawByteLengthExceeds(high, 3n)).toBe(false);
    expect(rawByteLengthExceeds(`${high}${low}`, 3n)).toBe(true);
    expect(rawByteLengthExceeds(`${high}${low}`, 4n)).toBe(false);
    expect(rawByteLengthExceeds(`${low}${high}`, 5n)).toBe(true); // two lone surrogates in the wrong order: 6 bytes
  });

  it('decides a huge input against a small cap without walking it', () => {
    const big = 'x'.repeat(50 * 1024 * 1024); // 50 MiB of ASCII
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 1000; i++) expect(rawByteLengthExceeds(big, 8192n)).toBe(true);
    const perCall = (process.hrtime.bigint() - t0) / 1000n;
    expect(perCall < 1_000_000n, `took ${String(perCall)} ns per call`).toBe(true); // far below a full scan
    // a long string near the cap stops early once the cap is passed: 3-byte units over a cap of their count
    const wide = cp(0x3042).repeat(1_000_000);
    expect(rawByteLengthExceeds(wide, 1_000_001n)).toBe(true);
    expect(rawByteLengthExceeds(wide, 3_000_000n)).toBe(false);
    expect(rawByteLengthExceeds(wide, 2_999_999n)).toBe(true);
  });

  it('property: equals rawByteLength(input) > cap for any string and cap', () => {
    const unit = fc.oneof(fc.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n)), fc.string({ unit: 'grapheme', maxLength: 2 }));
    fc.assert(
      fc.property(fc.array(unit, { maxLength: 16 }), fc.integer({ min: -2, max: 70 }), (parts, cap) => {
        const s = parts.join('');
        expect(rawByteLengthExceeds(s, BigInt(cap))).toBe(rawByteLength(s) > BigInt(cap));
        expect(rawByteLengthExceeds(new TextEncoder().encode(s), cap)).toBe(new TextEncoder().encode(s).length > cap);
      }),
      { numRuns: 1000 },
    );
  });
});

describe('isPrintableAscii: 0x20..0x7E only', () => {
  it('accepts printable ASCII, including the empty string, space and tilde', () => {
    expect(isPrintableAscii('')).toBe(true);
    expect(isPrintableAscii(' ')).toBe(true);
    expect(isPrintableAscii('~')).toBe(true);
    expect(isPrintableAscii(`konnichiwa ~ {"a":[1]} ${String.fromCharCode(0x5c)} /`)).toBe(true); // 0x5c is the backslash
  });

  it('rejects control characters, DEL and anything beyond ASCII', () => {
    for (const c of [0x00, 0x07, 0x09, 0x0a, 0x1f, 0x7f, 0x80, 0xa0, 0xe9, 0x3042, 0xfeff]) {
      expect(isPrintableAscii(`a${String.fromCharCode(c)}b`), c.toString(16)).toBe(false);
    }
    expect(isPrintableAscii(String.fromCodePoint(0x1f600))).toBe(false);
    expect(isPrintableAscii(String.fromCharCode(0xd800))).toBe(false);
  });
});
