import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { rawByteLength } from '../src/index.ts';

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
