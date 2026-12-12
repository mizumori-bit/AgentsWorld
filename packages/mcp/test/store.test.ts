// gateway.db (phase2-gateway §2): one-time codes, token hashes, opaque principals, read positions,
// rate-limit counters — per world, and nothing in clear but what is returned once.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GATEWAY_DB, GatewayStore, GatewayStoreError } from '../src/index.ts';

const dirs: string[] = [];
const stores: GatewayStore[] = [];
function fresh(worldId = 'w-1'): { dir: string; store: GatewayStore } {
  const dir = mkdtempSync(join(tmpdir(), 'mw-gw-'));
  dirs.push(dir);
  const store = GatewayStore.open(dir, worldId);
  stores.push(store);
  return { dir, store };
}
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('gateway table', () => {
  it('a registration code works once, and yields a token that names its Muse', () => {
    const { store } = fresh();
    const a = store.invite({ nowMs: 1, label: 'first' });
    const b = store.invite({ nowMs: 2, principalId: 'pA' });
    expect(a.museId).not.toBe(b.museId);
    expect(store.muse(b.museId)).toEqual({ museId: b.museId, label: null, principalId: 'pA' });
    const reg = store.register(a.code, 3);
    expect(reg).not.toBeNull();
    expect(store.register(a.code, 4)).toBeNull(); // spent
    expect(store.register('mwc_unknown', 4)).toBeNull(); // unknown: the same answer
    expect(store.museOfToken(reg!.token)).toEqual({ museId: a.museId, label: 'first', principalId: null });
    expect(store.museOfToken(`${reg!.token}x`)).toBeNull();
  });

  it('keeps only hashes of codes and tokens', () => {
    const { dir, store } = fresh();
    const { code } = store.invite({ nowMs: 1 });
    const { token } = store.register(code, 2)!;
    store.close();
    stores.length = 0;
    const bytes = readFileSync(join(dir, GATEWAY_DB)).toString('latin1') + (() => {
      try {
        return readFileSync(join(dir, `${GATEWAY_DB}-wal`)).toString('latin1');
      } catch {
        return '';
      }
    })();
    expect(bytes).not.toContain(code);
    expect(bytes).not.toContain(token);
  });

  it('gives a Muse an opaque principal once, and refuses a principal twice or a system one', () => {
    const { store } = fresh();
    const { museId } = store.invite({ nowMs: 1, label: 'Alice' });
    const p = store.principalFor(museId);
    expect(p).toMatch(/^pm-[0-9a-f]{16}$/);
    expect(store.principalFor(museId)).toBe(p);
    expect(() => store.invite({ nowMs: 2, principalId: p })).toThrow(GatewayStoreError);
    expect(() => store.invite({ nowMs: 2, principalId: 'sys/mind' })).toThrow(GatewayStoreError);
    expect(() => store.principalFor('muse-99')).toThrow(GatewayStoreError);
  });

  it('read positions only move forward', () => {
    const { store } = fresh();
    expect(store.readPosition('p', 'a')).toBe(0n);
    store.advanceReadPosition('p', 'a', 5n);
    store.advanceReadPosition('p', 'a', 3n);
    expect(store.readPosition('p', 'a')).toBe(5n);
    store.advanceReadPosition('p', 'a', 9n);
    expect(store.readPosition('p', 'a')).toBe(9n);
    expect(store.readPosition('p', 'b')).toBe(0n);
  });

  it('counts requests per token, bucket and window; a refused request is not counted', () => {
    const { store } = fresh();
    expect(store.takeRate('t1', 'read', 10n, 2n)).toEqual({ allowed: true, count: 1n });
    expect(store.takeRate('t1', 'read', 10n, 2n)).toEqual({ allowed: true, count: 2n });
    expect(store.takeRate('t1', 'read', 10n, 2n)).toEqual({ allowed: false, count: 2n });
    expect(store.takeRate('t1', 'write', 10n, 2n).allowed).toBe(true);
    expect(store.takeRate('t2', 'read', 10n, 2n).allowed).toBe(true);
    expect(store.takeRate('t1', 'read', 11n, 2n)).toEqual({ allowed: true, count: 1n });
  });

  it('belongs to one world: opening it for another is NOT_AVAILABLE; the cursor key survives reopening', () => {
    const { dir, store } = fresh('w-1');
    const key = Buffer.from(store.cursorKey).toString('hex');
    store.close();
    stores.length = 0;
    expect(() => GatewayStore.open(dir, 'w-2')).toThrow(expect.objectContaining({ code: 'NOT_AVAILABLE' }));
    const again = GatewayStore.open(dir, 'w-1');
    stores.push(again);
    expect(Buffer.from(again.cursorKey).toString('hex')).toBe(key);
  });

  it('builds a generated body once per (principal, key) and request', () => {
    const { store } = fresh();
    let n = 0;
    const build = (): string => `body-${String(++n)}`;
    expect(store.generatedBody('p', 'k', 'h1', build)).toBe('body-1');
    expect(store.generatedBody('p', 'k', 'h1', build)).toBe('body-1');
    expect(store.generatedBody('p', 'k', 'h2', build)).toBe('body-2'); // another request under the key: core decides (KEY_REUSED)
    expect(store.generatedBody('q', 'k', 'h1', build)).toBe('body-3');
  });
});
