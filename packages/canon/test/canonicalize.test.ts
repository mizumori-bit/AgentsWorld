import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CanonError, H, canonicalBytes, canonicalize, compareUtf8, parseStrict, sha256Hex } from '../src/index.ts';
import type { CValue } from '../src/index.ts';

// ---------------------------------------------------------------------------
// A tiny independent canonicalizer, written here on purpose: it shares no code
// with src/. Strings and literals go through the engine's JSON.stringify (the
// profile defines C1 string serialization as "the same as ECMAScript
// JSON.stringify"); keys are ASCII so the default sort is byte order.
// ---------------------------------------------------------------------------
function indepC1(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(indepC1).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${indepC1(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

function indepH(domain: string, ...items: unknown[]): string {
  return createHash('sha256')
    .update(Buffer.from(indepC1([domain, ...items]), 'utf8'))
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Arbitraries for the C1 domain
// ---------------------------------------------------------------------------
const PRINTABLE = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i));
const keyArb = fc
  .string({ unit: fc.constantFrom(...PRINTABLE), minLength: 1, maxLength: 6 })
  .filter((k) => k !== '__proto__');
const stringArb = fc.oneof(
  fc.string({ unit: 'grapheme', maxLength: 8 }).map((s) => s.normalize('NFC')),
  fc.string({ unit: fc.constantFrom('"', '\\', '/', '\b', '\f', '\n', '\r', '\t', '\u0000', '\u001f', '\u007f', '\u2028', '\u2029', 'a', 'é', '\u{1F600}'), maxLength: 6 }).map((s) => s.normalize('NFC')),
  fc.constantFrom('0', '10', '9223372036854775807', '-1', ''),
);
const valueArb: fc.Arbitrary<CValue> = fc.letrec<{ value: CValue }>((tie) => ({
  value: fc.oneof(
    { maxDepth: 4, depthSize: 'small' },
    fc.constant(null),
    fc.boolean(),
    stringArb,
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(keyArb, tie('value'), { maxKeys: 4 }),
  ),
})).value;

/** Re-serialize with a different key order and optional whitespace (still plain JSON text). */
function scramble(v: CValue, order: 'reverse' | 'rotate', pretty: boolean): string {
  const walk = (x: CValue): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (typeof x === 'object' && x !== null) {
      const o = x as { readonly [k: string]: CValue };
      let keys = Object.keys(o);
      keys = order === 'reverse' ? keys.reverse() : [...keys.slice(1), ...keys.slice(0, 1)];
      // an array of pairs keeps the chosen order even for integer-like keys
      return { __pairs: keys.map((k) => [k, walk(o[k] as CValue)]) };
    }
    return x;
  };
  const emit = (x: unknown): string => {
    if (Array.isArray(x)) return `[${x.map(emit).join(pretty ? ' , ' : ',')}]`;
    if (typeof x === 'object' && x !== null) {
      const pairs = (x as { __pairs: [string, unknown][] }).__pairs;
      return `{${pairs.map(([k, val]) => `${JSON.stringify(k)}${pretty ? ' :\n ' : ':'}${emit(val)}`).join(pretty ? ',\t' : ',')}}`;
    }
    return JSON.stringify(x);
  };
  return emit(walk(v));
}

describe('canonicalize (C1)', () => {
  it('sorts keys, keeps array order, emits no whitespace', () => {
    expect(canonicalize({ b: ['2', '1'], a: null, c: { z: true, y: false } })).toBe(
      '{"a":null,"b":["2","1"],"c":{"y":false,"z":true}}',
    );
  });

  it('sorts keys by byte order, not by insertion or numeric order', () => {
    expect(canonicalize({ b: '1', B: '2', '10': '3', '9': '4', _: '5', ' ': '6' })).toBe(
      '{" ":"6","10":"3","9":"4","B":"2","_":"5","b":"1"}',
    );
  });

  it('escapes exactly like JSON.stringify', () => {
    const s = '"\\/\b\f\n\r\t\u0000\u0001\u001f\u007f\u2028\u2029é\u{1F600}';
    expect(canonicalize(s)).toBe(JSON.stringify(s));
    expect(canonicalize('\u001f')).toBe('"\\u001f"');
    expect(canonicalize('\u007f\u2028\u2029')).toBe('"\u007f\u2028\u2029"');
    expect(canonicalize('/')).toBe('"/"');
  });

  it('encodes non-ASCII as raw UTF-8', () => {
    expect([...canonicalBytes('é')]).toEqual([0x22, 0xc3, 0xa9, 0x22]);
    expect([...canonicalBytes('\u{1F600}')]).toEqual([0x22, 0xf0, 0x9f, 0x98, 0x80, 0x22]);
  });

  it.each([
    ['number', 10],
    ['negative zero', -0],
    ['float', 1.5],
    ['NaN', Number.NaN],
    ['bigint', 10n],
    ['undefined', undefined],
    ['function', () => 1],
    ['symbol', Symbol('x')],
    ['Date', new Date(0)],
    ['Map', new Map()],
    ['class instance', new (class Foo {
      readonly x = '1';
    })()],
    ['nested number', { a: [{ b: 1 }] }],
    ['undefined property', { a: undefined }],
    ['sparse array', [, 'x']], // eslint-disable-line no-sparse-arrays
    ['object with toJSON on a prototype', Object.create({ toJSON: () => 'x' })],
  ])('rejects %s', (_name, v) => {
    expect(() => canonicalize(v)).toThrow(CanonError);
  });

  it('rejects lone surrogates, non-NFC strings and bad keys', () => {
    expect(() => canonicalize('\ud800')).toThrow(/LONE_SURROGATE/);
    expect(() => canonicalize(['e\u0301'])).toThrow(/NOT_NFC/);
    expect(() => canonicalize({ é: '1' })).toThrow(/BAD_KEY/);
    expect(() => canonicalize({ '': '1' })).toThrow(/BAD_KEY/);
    expect(() => canonicalize({ [Symbol('s')]: '1' })).toThrow(/NOT_C1_VALUE/);
  });

  it('does not call toJSON', () => {
    expect(canonicalize({ toJSON: 'x' })).toBe('{"toJSON":"x"}');
  });

  it('accepts null-prototype objects', () => {
    const o = Object.create(null) as Record<string, string>;
    o['b'] = '1';
    o['a'] = '2';
    expect(canonicalize(o)).toBe('{"a":"2","b":"1"}');
  });

  it('property: agrees with the independent canonicalizer', () => {
    fc.assert(
      fc.property(valueArb, (v) => {
        expect(canonicalize(v)).toBe(indepC1(v));
      }),
      { numRuns: 500 },
    );
  });

  it('property: canonicalize(parse(x)) is stable under key reordering and whitespace', () => {
    fc.assert(
      fc.property(valueArb, fc.constantFrom('reverse' as const, 'rotate' as const), fc.boolean(), (v, order, pretty) => {
        const canonical = canonicalize(v);
        expect(canonicalize(parseStrict(scramble(v, order, pretty)))).toBe(canonical);
        expect(canonicalize(parseStrict(new TextEncoder().encode(scramble(v, order, pretty))))).toBe(canonical);
        // canonical text is a fixed point
        expect(canonicalize(parseStrict(canonical))).toBe(canonical);
      }),
      { numRuns: 500 },
    );
  });

  it('property: parseStrict(canonicalize(x)) round-trips the value', () => {
    fc.assert(
      fc.property(valueArb, (v) => {
        expect(parseStrict(canonicalize(v))).toEqual(v);
      }),
      { numRuns: 300 },
    );
  });
});

describe('H', () => {
  it('is SHA-256 over C1([domain, ...items]) in lowercase hex', () => {
    expect(H('d')).toBe(createHash('sha256').update('["d"]').digest('hex'));
    expect(H('d', { b: '1', a: '2' }, ['x'])).toBe(
      createHash('sha256').update('["d",{"a":"2","b":"1"},["x"]]').digest('hex'),
    );
    expect(H('d')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('matches the SHA-256 test vector for "abc"', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(sha256Hex('abc'));
  });

  it('property: agrees with the independent implementation', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 8 }).map((s) => s.normalize('NFC')), fc.array(valueArb, { maxLength: 3 }), (d, items) => {
        expect(H(d, ...items)).toBe(indepH(d, ...items));
      }),
      { numRuns: 200 },
    );
  });
});

describe('known vector: payloadDigest of the spec §7 command k1 (AC-11)', () => {
  const K1_TEXT =
    '{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}';
  const EXPECTED = '5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9';

  it('H("request-v1", k1) equals the value fixed by the spec', () => {
    expect(H('request-v1', parseStrict(K1_TEXT))).toBe(EXPECTED);
    expect(H('request-v1', parseStrict(new TextEncoder().encode(K1_TEXT)))).toBe(EXPECTED);
  });

  it('field-order permutations give the same digest', () => {
    const permuted =
      '{"plan":[{"ops":[{"qty":"3","resource":"grain","to":"B","kind":"TRANSFER"}],"after":"0"},{"ops":[{"to":"G","kind":"TRANSFER","qty":"2","resource":"grain"}],"after":"4"}],"expiresTick":"9","actor":"A","key":"k1","schema":"command-v1"}';
    const spaced = K1_TEXT.replaceAll(',', ' ,\n').replaceAll(':', ' : ');
    expect(H('request-v1', parseStrict(permuted))).toBe(EXPECTED);
    expect(H('request-v1', parseStrict(spaced))).toBe(EXPECTED);
  });

  it('property: any key order of k1 gives the same digest', () => {
    const k1 = parseStrict(K1_TEXT);
    fc.assert(
      fc.property(fc.constantFrom('reverse' as const, 'rotate' as const), fc.boolean(), (order, pretty) => {
        expect(H('request-v1', parseStrict(scramble(k1, order, pretty)))).toBe(EXPECTED);
      }),
    );
  });

  it('changing qty changes the digest; reordering the plan array changes it too', () => {
    expect(H('request-v1', parseStrict(K1_TEXT.replace('"qty":"3"', '"qty":"4"')))).not.toBe(EXPECTED);
    const k1 = parseStrict(K1_TEXT) as { plan: CValue[] };
    expect(H('request-v1', { ...k1, plan: [...k1.plan].reverse() })).not.toBe(EXPECTED);
  });
});

describe('compareUtf8', () => {
  it('orders like the UTF-8 byte order, including astral vs U+E000..U+FFFF', () => {
    const samples = ['', 'a', 'ab', 'b', 'é', '\uffff', '\ue000', '\u{10000}', '\u{1F600}', 'a\u{10000}', 'a\uffff', '~', ' '];
    const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    for (const a of samples) for (const b of samples) expect(compareUtf8(a, b)).toBe(Math.sign(byBytes(a, b)));
    // the case where UTF-16 code unit order disagrees with UTF-8 byte order
    const utf16Less = (a: string, b: string): boolean => a < b;
    expect(utf16Less(String.fromCodePoint(0x10000), String.fromCodePoint(0xffff))).toBe(true);
    expect(compareUtf8('\u{10000}', '\uffff')).toBe(1);
  });

  it('property: agrees with Buffer.compare on UTF-8 bytes', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme' }), fc.string({ unit: 'grapheme' }), (a, b) => {
        expect(compareUtf8(a, b)).toBe(Math.sign(Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))));
      }),
      { numRuns: 500 },
    );
  });
});
