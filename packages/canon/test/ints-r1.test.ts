import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CanonError,
  INT64_MAX,
  INT64_MIN,
  bit,
  draw64,
  drawHex,
  isHex64,
  isId,
  isIntString,
  isSignedIntString,
  parseIntString,
  parseSignedIntString,
  toIntString,
  toSignedIntString,
} from '../src/index.ts';

describe('IntString', () => {
  it('accepts canonical non-negative decimals', () => {
    for (const s of ['0', '1', '10', '9223372036854775807']) expect(isIntString(s)).toBe(true);
    expect(parseIntString('10')).toBe(10n);
  });

  it.each(['010', '01', '00', '', ' 1', '1 ', '+1', '-1', '-0', '1.0', '1e3', '0x10', '\uff11', '1\n', '1_000'])(
    'rejects %j',
    (s) => {
      expect(isIntString(s)).toBe(false);
      expect(() => parseIntString(s)).toThrow(CanonError);
    },
  );

  it('rejects non-strings', () => {
    for (const v of [10, 10n, null, undefined, ['1'], { v: '1' }, true]) expect(isIntString(v)).toBe(false);
  });

  it('enforces the int64 upper boundary', () => {
    expect(INT64_MAX).toBe(2n ** 63n - 1n);
    expect(isIntString('9223372036854775807')).toBe(true);
    expect(isIntString('9223372036854775808')).toBe(false);
    expect(isIntString('18446744073709551616')).toBe(false);
    expect(isIntString('1'.repeat(5000))).toBe(false);
    expect(parseIntString('9223372036854775807')).toBe(INT64_MAX);
  });

  it('toIntString range-checks before storing', () => {
    expect(toIntString(0n)).toBe('0');
    expect(toIntString(INT64_MAX)).toBe('9223372036854775807');
    expect(() => toIntString(INT64_MAX + 1n)).toThrow(CanonError);
    expect(() => toIntString(-1n)).toThrow(CanonError);
  });

  it('property: round-trips every in-range value', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: INT64_MAX }), (n) => {
        expect(parseIntString(toIntString(n))).toBe(n);
        expect(isIntString(n.toString())).toBe(true);
      }),
    );
  });
});

describe('SignedIntString', () => {
  it('accepts canonical signed decimals', () => {
    for (const s of ['0', '1', '-1', '-10', '9223372036854775807', '-9223372036854775808']) {
      expect(isSignedIntString(s)).toBe(true);
    }
    expect(parseSignedIntString('-10')).toBe(-10n);
  });

  it.each(['-0', '-01', '01', '--1', '+1', '-', '', '- 1', '1.0', '-1.0'])('rejects %j', (s) => {
    expect(isSignedIntString(s)).toBe(false);
    expect(() => parseSignedIntString(s)).toThrow(CanonError);
  });

  it('enforces both int64 boundaries', () => {
    expect(INT64_MIN).toBe(-(2n ** 63n));
    expect(isSignedIntString('9223372036854775808')).toBe(false);
    expect(isSignedIntString('-9223372036854775809')).toBe(false);
    expect(parseSignedIntString('-9223372036854775808')).toBe(INT64_MIN);
    expect(toSignedIntString(INT64_MIN)).toBe('-9223372036854775808');
    expect(() => toSignedIntString(INT64_MIN - 1n)).toThrow(CanonError);
    expect(() => toSignedIntString(INT64_MAX + 1n)).toThrow(CanonError);
  });

  it('property: round-trips every in-range value', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: INT64_MIN, max: INT64_MAX }), (n) => {
        expect(parseSignedIntString(toSignedIntString(n))).toBe(n);
      }),
    );
  });
});

describe('Id and Hex64', () => {
  it('Id: case-sensitive ASCII, 1..64 characters, restricted alphabet', () => {
    for (const s of ['A', 'a', 'k1', 'o/1', 'j/12/0', 'c/3', 'sys/router', 'a.b_c:d-e', '0', 'A'.repeat(64)]) {
      expect(isId(s)).toBe(true);
    }
    for (const s of ['', '.a', '/a', '-a', '_a', ':a', 'a b', 'a\n', 'é', 'a,b', 'A'.repeat(65), 'a\u0000']) {
      expect(isId(s)).toBe(false);
    }
    expect(isId(1)).toBe(false);
  });

  it('Hex64: exactly 64 lowercase hex characters', () => {
    expect(isHex64('0'.repeat(64))).toBe(true);
    expect(isHex64('abcdef0123456789'.repeat(4))).toBe(true);
    expect(isHex64('A'.repeat(64))).toBe(false);
    expect(isHex64('0'.repeat(63))).toBe(false);
    expect(isHex64('0'.repeat(65))).toBe(false);
    expect(isHex64(`${'0'.repeat(64)}\n`)).toBe(false);
    expect(isHex64('g'.repeat(64))).toBe(false);
  });
});

describe('R1 local draws', () => {
  const seed = '0'.repeat(64);
  const rule = 'ab'.repeat(32);
  // independent computation: the C1 text of the draw input written out by hand
  const manual = (stream: string, entity: string, tick: string, index: string): string =>
    createHash('sha256')
      .update(`["draw-v1","${seed}","${rule}","${stream}","${entity}","${tick}","${index}"]`, 'utf8')
      .digest('hex');

  it('drawHex = H("draw-v1", seed, ruleDigest, stream, entity, tick, drawIndex)', () => {
    expect(drawHex(seed, rule, 'terrain', '0,1', '0', '0')).toBe(manual('terrain', '0,1', '0', '0'));
    expect(drawHex(seed, rule, 's', 'e', '7', '3')).toBe(manual('s', 'e', '7', '3'));
  });

  it('draw64 reads the first 8 bytes as an unsigned big-endian integer; bit is its lowest bit', () => {
    const hex = manual('terrain', '2,1', '0', '0');
    const expected = Buffer.from(hex, 'hex').readBigUInt64BE(0);
    expect(draw64(seed, rule, 'terrain', '2,1', '0', '0')).toBe(expected);
    expect(bit(seed, rule, 'terrain', '2,1', '0', '0')).toBe(expected & 1n);
    expect(draw64(seed, rule, 'terrain', '2,1', '0', '0')).toBeLessThan(2n ** 64n);
  });

  it('each argument separates the stream; there is no hidden sequential state', () => {
    const base = drawHex(seed, rule, 'terrain', '0,1', '0', '0');
    const others = [
      drawHex('1'.repeat(64), rule, 'terrain', '0,1', '0', '0'),
      drawHex(seed, 'cd'.repeat(32), 'terrain', '0,1', '0', '0'),
      drawHex(seed, rule, 'other', '0,1', '0', '0'),
      drawHex(seed, rule, 'terrain', '1,1', '0', '0'),
      drawHex(seed, rule, 'terrain', '0,1', '1', '0'),
      drawHex(seed, rule, 'terrain', '0,1', '0', '1'),
    ];
    expect(new Set([base, ...others]).size).toBe(7);
    // drawing again, after unrelated draws, returns the same value
    expect(drawHex(seed, rule, 'terrain', '0,1', '0', '0')).toBe(base);
  });

  it('rejects malformed seeds, digests, ticks and indexes', () => {
    expect(() => drawHex('00', rule, 's', 'e', '0', '0')).toThrow(CanonError);
    expect(() => drawHex(seed, 'XY'.repeat(32), 's', 'e', '0', '0')).toThrow(CanonError);
    expect(() => drawHex(seed, rule, 's', 'e', '00', '0')).toThrow(CanonError);
    expect(() => drawHex(seed, rule, 's', 'e', '0', '-1')).toThrow(CanonError);
  });
});
