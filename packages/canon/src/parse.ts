import { CanonError, isNfc, isValidKey, isWellFormedUnicode } from './value.ts';
import type { CValue } from './value.ts';

/** Maximum container nesting accepted by the strict parser (profile §1.2). */
export const MAX_DEPTH = 16;

const CH_TAB = 0x09;
const CH_LF = 0x0a;
const CH_CR = 0x0d;
const CH_SPACE = 0x20;
const CH_QUOTE = 0x22;
const CH_COMMA = 0x2c;
const CH_MINUS = 0x2d;
const CH_0 = 0x30;
const CH_9 = 0x39;
const CH_COLON = 0x3a;
const CH_LBRACKET = 0x5b;
const CH_BACKSLASH = 0x5c;
const CH_RBRACKET = 0x5d;
const CH_LBRACE = 0x7b;
const CH_RBRACE = 0x7d;

function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  return -1;
}

class Parser {
  readonly #text: string;
  #pos = 0;

  constructor(text: string) {
    this.#text = text;
  }

  parseDocument(): CValue {
    this.#skipWs();
    const v = this.#value(0);
    this.#skipWs();
    if (this.#pos !== this.#text.length) {
      throw new CanonError('SYNTAX', 'unexpected trailing content', this.#pos);
    }
    return v;
  }

  #skipWs(): void {
    const t = this.#text;
    while (this.#pos < t.length) {
      const c = t.charCodeAt(this.#pos);
      if (c === CH_SPACE || c === CH_TAB || c === CH_LF || c === CH_CR) this.#pos++;
      else break;
    }
  }

  #value(depth: number): CValue {
    const t = this.#text;
    if (this.#pos >= t.length) throw new CanonError('SYNTAX', 'unexpected end of input', this.#pos);
    const c = t.charCodeAt(this.#pos);
    if (c === CH_LBRACE) return this.#object(depth + 1);
    if (c === CH_LBRACKET) return this.#array(depth + 1);
    if (c === CH_QUOTE) return this.#string(false);
    if (c === CH_MINUS || (c >= CH_0 && c <= CH_9)) {
      throw new CanonError('NUMBER_TOKEN', 'JSON number tokens are outside the C1 domain', this.#pos);
    }
    if (t.startsWith('true', this.#pos)) {
      this.#pos += 4;
      return true;
    }
    if (t.startsWith('false', this.#pos)) {
      this.#pos += 5;
      return false;
    }
    if (t.startsWith('null', this.#pos)) {
      this.#pos += 4;
      return null;
    }
    throw new CanonError('SYNTAX', 'unexpected token', this.#pos);
  }

  #object(depth: number): CValue {
    if (depth > MAX_DEPTH) throw new CanonError('TOO_DEEP', `nesting deeper than ${String(MAX_DEPTH)}`, this.#pos);
    const t = this.#text;
    const out: Record<string, CValue> = {};
    const seen = new Set<string>();
    this.#pos++; // {
    this.#skipWs();
    if (t.charCodeAt(this.#pos) === CH_RBRACE) {
      this.#pos++;
      return out;
    }
    for (;;) {
      this.#skipWs();
      if (t.charCodeAt(this.#pos) !== CH_QUOTE) throw new CanonError('SYNTAX', 'expected object key', this.#pos);
      const keyPos = this.#pos;
      const key = this.#string(true);
      if (seen.has(key)) throw new CanonError('DUPLICATE_KEY', `duplicate key ${JSON.stringify(key)}`, keyPos);
      seen.add(key);
      this.#skipWs();
      if (t.charCodeAt(this.#pos) !== CH_COLON) throw new CanonError('SYNTAX', "expected ':'", this.#pos);
      this.#pos++;
      this.#skipWs();
      const v = this.#value(depth);
      // defineProperty so that a key such as "__proto__" becomes an ordinary own property
      Object.defineProperty(out, key, { value: v, enumerable: true, writable: true, configurable: true });
      this.#skipWs();
      const c = t.charCodeAt(this.#pos);
      if (c === CH_COMMA) {
        this.#pos++;
        continue;
      }
      if (c === CH_RBRACE) {
        this.#pos++;
        return out;
      }
      throw new CanonError('SYNTAX', "expected ',' or '}'", this.#pos);
    }
  }

  #array(depth: number): CValue {
    if (depth > MAX_DEPTH) throw new CanonError('TOO_DEEP', `nesting deeper than ${String(MAX_DEPTH)}`, this.#pos);
    const t = this.#text;
    const out: CValue[] = [];
    this.#pos++; // [
    this.#skipWs();
    if (t.charCodeAt(this.#pos) === CH_RBRACKET) {
      this.#pos++;
      return out;
    }
    for (;;) {
      this.#skipWs();
      out.push(this.#value(depth));
      this.#skipWs();
      const c = t.charCodeAt(this.#pos);
      if (c === CH_COMMA) {
        this.#pos++;
        continue;
      }
      if (c === CH_RBRACKET) {
        this.#pos++;
        return out;
      }
      throw new CanonError('SYNTAX', "expected ',' or ']'", this.#pos);
    }
  }

  #string(isKey: boolean): string {
    const t = this.#text;
    const start = this.#pos;
    this.#pos++; // opening quote
    let out = '';
    let segStart = this.#pos;
    for (;;) {
      if (this.#pos >= t.length) throw new CanonError('SYNTAX', 'unterminated string', start);
      const c = t.charCodeAt(this.#pos);
      if (c === CH_QUOTE) {
        out += t.slice(segStart, this.#pos);
        this.#pos++;
        break;
      }
      if (c < 0x20) throw new CanonError('SYNTAX', 'unescaped control character in string', this.#pos);
      if (c !== CH_BACKSLASH) {
        this.#pos++;
        continue;
      }
      out += t.slice(segStart, this.#pos);
      this.#pos++;
      if (this.#pos >= t.length) throw new CanonError('SYNTAX', 'unterminated escape', start);
      const e = t.charAt(this.#pos);
      this.#pos++;
      switch (e) {
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'u': {
          if (this.#pos + 4 > t.length) throw new CanonError('SYNTAX', 'truncated \\u escape', this.#pos);
          let unit = 0;
          for (let k = 0; k < 4; k++) {
            const h = hexDigit(t.charCodeAt(this.#pos + k));
            if (h < 0) throw new CanonError('SYNTAX', 'bad \\u escape', this.#pos + k);
            unit = unit * 16 + h;
          }
          this.#pos += 4;
          out += String.fromCharCode(unit);
          break;
        }
        default:
          throw new CanonError('SYNTAX', 'unknown escape', this.#pos - 1);
      }
      segStart = this.#pos;
    }
    if (isKey) {
      if (!isValidKey(out)) {
        throw new CanonError('BAD_KEY', 'object keys must be non-empty printable ASCII', start);
      }
      return out;
    }
    if (!isWellFormedUnicode(out)) throw new CanonError('LONE_SURROGATE', 'string contains a lone surrogate', start);
    if (!isNfc(out)) throw new CanonError('NOT_NFC', 'string is not NFC-normalized', start);
    return out;
  }
}

/**
 * Strict parser for external input (profile §1.2). Accepts bytes or an already
 * decoded string. Never repairs input: anything outside the domain throws CanonError.
 */
export function parseStrict(input: Uint8Array | string): CValue {
  let text: string;
  if (typeof input === 'string') {
    if (!isWellFormedUnicode(input)) throw new CanonError('LONE_SURROGATE', 'input text contains a lone surrogate');
    text = input;
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      throw new CanonError('INVALID_UTF8', 'input is not valid UTF-8');
    }
  }
  if (text.charCodeAt(0) === 0xfeff) throw new CanonError('BOM', 'byte order mark is not allowed', 0);
  return new Parser(text).parseDocument();
}
