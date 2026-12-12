// Opaque cursors (phase2-gateway §3): sealed positions nobody can read, forge or carry elsewhere.
import { describe, expect, it } from 'vitest';
import { CursorCodec } from '../src/index.ts';

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(8);
const POS = { worldId: 'w-1', principalId: 'pm-0123456789abcdef', positions: [['m/1', 41n], ['m/7', 3n]] as const };

describe('cursor', () => {
  it('round-trips a position, and the same position always gives the same cursor', () => {
    const codec = new CursorCodec(KEY);
    const c = codec.seal(POS);
    expect(c).toMatch(/^mwc1\.[A-Za-z0-9_-]+$/);
    expect(codec.open(c)).toEqual(POS);
    expect(new CursorCodec(KEY).seal(POS)).toBe(c);
    expect(codec.seal({ ...POS, positions: [['m/1', 42n], ['m/7', 3n]] })).not.toBe(c);
  });

  it('says nothing readable: neither the ids nor the seq appear in it', () => {
    const c = new CursorCodec(KEY).seal(POS);
    const decoded = Buffer.from(c.slice('mwc1.'.length), 'base64url').toString('latin1');
    for (const part of ['w-1', 'pm-0123', 'm/1', 'm/7', '"41"']) expect(decoded).not.toContain(part);
  });

  it('refuses a tampered cursor, one sealed with another key, and anything that is not a cursor', () => {
    const codec = new CursorCodec(KEY);
    const c = codec.seal(POS);
    const raw = Buffer.from(c.slice(5), 'base64url');
    for (let i = 0; i < raw.length; i += 7) {
      const t = Buffer.from(raw);
      t[i] = (t[i] ?? 0) ^ 1;
      expect(codec.open(`mwc1.${t.toString('base64url')}`)).toBeNull();
    }
    expect(new CursorCodec(OTHER_KEY).open(c)).toBeNull();
    for (const bad of ['', 'mwc1.', 'mwc1.AAAA', c.slice(0, -2), `${c}x`, `mwc2.${c.slice(5)}`, 42, null, { cursor: c }, 'x'.repeat(5000)]) {
      expect(codec.open(bad)).toBeNull();
    }
  });
});
