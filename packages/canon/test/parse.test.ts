import { describe, expect, it } from 'vitest';
import { CanonError, MAX_DEPTH, canonicalize, parseStrict } from '../src/index.ts';

function codeOf(input: Uint8Array | string): string {
  try {
    parseStrict(input);
  } catch (e) {
    if (e instanceof CanonError) return e.code;
    throw e;
  }
  return 'OK';
}

const bytes = (...b: number[]): Uint8Array => Uint8Array.from(b);
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('parseStrict: accepted documents', () => {
  it('parses the C1 domain', () => {
    expect(parseStrict('{"a":"10","b":[true,false,null,"x"],"c":{}}')).toEqual({
      a: '10',
      b: [true, false, null, 'x'],
      c: {},
    });
    expect(parseStrict('"x"')).toBe('x');
    expect(parseStrict('null')).toBe(null);
    expect(parseStrict('[]')).toEqual([]);
  });

  it('accepts RFC 8259 whitespace around tokens', () => {
    expect(parseStrict(' \t\r\n{ "a" : [ "1" , "2" ] } \n')).toEqual({ a: ['1', '2'] });
  });

  it('accepts bytes and strings alike', () => {
    const text = '{"k":"é","s":"\\u00e9"}';
    expect(parseStrict(utf8(text))).toEqual(parseStrict(text));
    expect(parseStrict(utf8(text))).toEqual({ k: 'é', s: 'é' });
  });

  it('decodes every escape form', () => {
    expect(parseStrict('"\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041\\u00e9"')).toBe('"\\/\b\f\n\r\tAé');
  });

  it('accepts an escaped surrogate pair and raw astral characters', () => {
    expect(parseStrict('"\\ud83d\\ude00"')).toBe('\u{1F600}');
    expect(parseStrict(utf8('"\u{1F600}"'))).toBe('\u{1F600}');
  });

  it('keeps "__proto__" as an ordinary own key', () => {
    const v = parseStrict('{"__proto__":"x","a":"y"}') as Record<string, unknown>;
    expect(Object.keys(v).sort()).toEqual(['__proto__', 'a']);
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(canonicalize(v)).toBe('{"__proto__":"x","a":"y"}');
  });

  it('accepts U+FEFF inside a string (only a leading BOM is rejected)', () => {
    expect(parseStrict('"a\ufeffb"')).toBe('a\ufeffb');
  });
});

describe('parseStrict: number tokens are outside the domain', () => {
  it('accepts "10" and rejects 10', () => {
    expect(parseStrict('{"qty":"10"}')).toEqual({ qty: '10' });
    expect(codeOf('{"qty":10}')).toBe('NUMBER_TOKEN');
  });

  it.each(['0', '-0', '1.5', '-1', '1e3', '[1]', '{"a":[{"b":2}]}', '-', '01'])('rejects %s', (text) => {
    expect(codeOf(text)).toBe('NUMBER_TOKEN');
  });
});

describe('parseStrict: duplicate keys', () => {
  it('rejects duplicate keys with different values', () => {
    expect(codeOf('{"a":"1","a":"2"}')).toBe('DUPLICATE_KEY');
  });

  it('rejects duplicate keys even when the values are equal', () => {
    expect(codeOf('{"a":"1","a":"1"}')).toBe('DUPLICATE_KEY');
  });

  it('rejects keys that are equal only after unescaping', () => {
    expect(codeOf('{"a":"1","\\u0061":"2"}')).toBe('DUPLICATE_KEY');
    expect(codeOf('{"a/b":"1","a\\/b":"1"}')).toBe('DUPLICATE_KEY');
  });

  it('rejects duplicates in nested objects', () => {
    expect(codeOf('{"x":[{"k":"1","k":"1"}]}')).toBe('DUPLICATE_KEY');
  });

  it('allows the same key in different objects', () => {
    expect(codeOf('[{"k":"1"},{"k":"1"}]')).toBe('OK');
  });
});

describe('parseStrict: keys', () => {
  it('rejects empty and non-ASCII keys', () => {
    expect(codeOf('{"":"1"}')).toBe('BAD_KEY');
    expect(codeOf('{"é":"1"}')).toBe('BAD_KEY');
    expect(codeOf('{"\\u00e9":"1"}')).toBe('BAD_KEY');
    expect(codeOf('{"a\\tb":"1"}')).toBe('BAD_KEY');
    expect(codeOf('{"a\\u007fb":"1"}')).toBe('BAD_KEY');
  });

  it('accepts printable ASCII keys including space and tilde', () => {
    expect(codeOf('{" ~!\\"#":"1"}')).toBe('OK');
  });
});

describe('parseStrict: encoding', () => {
  it('rejects a UTF-8 BOM in bytes and U+FEFF at the start of text', () => {
    expect(codeOf(bytes(0xef, 0xbb, 0xbf, 0x22, 0x61, 0x22))).toBe('BOM');
    expect(codeOf('\ufeff"a"')).toBe('BOM');
  });

  it.each([
    ['truncated multi-byte sequence', bytes(0x22, 0xc3, 0x22)],
    ['stray continuation byte', bytes(0x22, 0x80, 0x22)],
    ['overlong encoding of "/"', bytes(0x22, 0xc0, 0xaf, 0x22)],
    ['UTF-8 encoded surrogate (CESU-8)', bytes(0x22, 0xed, 0xa0, 0x80, 0x22)],
    ['code point above U+10FFFF', bytes(0x22, 0xf4, 0x90, 0x80, 0x80, 0x22)],
    ['0xff byte', bytes(0x22, 0xff, 0x22)],
  ])('rejects invalid UTF-8: %s', (_name, input) => {
    expect(codeOf(input)).toBe('INVALID_UTF8');
  });

  it('rejects lone surrogates written as escapes', () => {
    expect(codeOf('"\\ud800"')).toBe('LONE_SURROGATE');
    expect(codeOf('"\\udc00"')).toBe('LONE_SURROGATE');
    expect(codeOf('"\\ude00\\ud83d"')).toBe('LONE_SURROGATE');
    expect(codeOf('"\\ud83dx"')).toBe('LONE_SURROGATE');
    expect(codeOf('{"a":["\\uD800"]}')).toBe('LONE_SURROGATE');
  });

  it('rejects a lone surrogate in a raw JS string input', () => {
    expect(codeOf('"\ud800"')).toBe('LONE_SURROGATE');
  });

  it('rejects non-NFC strings, raw or escaped', () => {
    const decomposed = 'e\u0301'; // NFC form is U+00E9
    expect(codeOf(utf8(`"${decomposed}"`))).toBe('NOT_NFC');
    expect(codeOf('"e\\u0301"')).toBe('NOT_NFC');
    expect(codeOf('"\\u212b"')).toBe('NOT_NFC'); // ANGSTROM SIGN normalizes to U+00C5
    expect(codeOf(utf8('"é"'))).toBe('OK');
  });
});

describe('parseStrict: syntax', () => {
  it.each([
    '',
    ' ',
    '{',
    '[',
    '{"a"}',
    '{"a":}',
    '{"a":"1",}',
    '["1",]',
    '[,]',
    "{'a':'1'}",
    '{a:"1"}',
    '"abc',
    '"a\\x"',
    '"\\u12"',
    '"\\u12g4"',
    '"a\nb"',
    '"a\tb"',
    'tru',
    'True',
    'nul',
    'undefined',
    'NaN',
    'Infinity',
    '"a" "b"',
    '{} {}',
    '"a",',
    '// c\n"a"',
  ])('rejects %j', (text) => {
    expect(codeOf(text)).toBe('SYNTAX');
  });

  it('rejects content after the first value', () => {
    expect(codeOf('"a"x')).toBe('SYNTAX');
    expect(codeOf('null null')).toBe('SYNTAX');
  });
});

describe('parseStrict: depth', () => {
  const nestArrays = (n: number): string => '['.repeat(n) + ']'.repeat(n);
  const nestObjects = (n: number): string => '{"a":'.repeat(n) + '"x"' + '}'.repeat(n);

  it(`accepts ${String(MAX_DEPTH)} nested containers and rejects ${String(MAX_DEPTH + 1)}`, () => {
    expect(MAX_DEPTH).toBe(16);
    expect(codeOf(nestArrays(16))).toBe('OK');
    expect(codeOf(nestArrays(17))).toBe('TOO_DEEP');
    expect(codeOf(nestObjects(16))).toBe('OK');
    expect(codeOf(nestObjects(17))).toBe('TOO_DEEP');
  });

  it('counts mixed containers', () => {
    const mixed = (n: number): string => '[{"a":'.repeat(n) + '"x"' + '}]'.repeat(n);
    expect(codeOf(mixed(8))).toBe('OK');
    expect(codeOf(`[${mixed(8)}]`)).toBe('TOO_DEEP');
  });

  it('a scalar inside the deepest allowed container is fine', () => {
    expect(codeOf(`${'['.repeat(16)}"x"${']'.repeat(16)}`)).toBe('OK');
  });
});
