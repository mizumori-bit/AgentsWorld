// Reconnecting while reading experience (phase2-gateway §3, §5; the ruling on "既読"): the stored
// read position advances only to a cursor the Muse sends back, so a lost poll answer is never
// skipped — a cursor-less poll delivers that page again, and `seq` tells repeats apart.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { WorldEngine, initWorld } from '@mw/engine';
import { EngineLink, GatewayStore, MuseGateway, serveGateway } from '@mw/mcp';
import { SLOW_TEST_TIMEOUT_MS, onCleanup, tempDir } from './helpers.ts';
import { answerOf, rawCall } from './phase2-helpers.ts';
import type { Answer } from './phase2-helpers.ts';

const SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url)));
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

describe('poll across lost answers', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('a lost page comes again on a cursor-less poll; nothing is skipped; repeats carry the same seq', async () => {
    const dir = join(tempDir('mw-poll-'), 'world');
    initWorld(dir, { seed: SEED, params: PARAMS });
    const engine = WorldEngine.open(dir, { fault: null });
    const store = GatewayStore.open(dir, engine.worldId);
    const gw = new MuseGateway({ link: new EngineLink(engine), store, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
    const server = await serveGateway(gw);
    onCleanup(async () => {
      await server.close();
      store.close();
      engine.close();
    });
    const { code } = store.invite({ nowMs: 0, principalId: 'pA' });
    const token = answerOf((await rawCall(server.url, null, 1, 'register', { code })).body)['token'] as string;
    let id = 10;
    const call = async (name: string, args: object = {}): Promise<Answer> => answerOf((await rawCall(server.url, token, ++id, name, args)).body);
    const seqs = (a: Answer): number[] => (a['items'] as { seq: string }[]).map((i) => Number(i.seq));

    // something to read: a routine that speaks every tick, twenty times
    const routine = { plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: b64('tick') }] }], maxRuns: '20', untilTick: '10000', stopIfHungerAtLeast: '50', everyTicks: '1', stopAfterFailures: '3' };
    expect((await call('set_routine', { key: 'r1', routine }))['code']).toBe('ACCEPTED');
    engine.step(40);

    const received = new Map<number, string>(); // what the Muse has, by seq
    const keep = (a: Answer): void => {
      for (const item of a['items'] as { seq: string }[]) received.set(Number(item.seq), JSON.stringify(item));
    };

    // page 1 arrives (no cursor yet: nothing is proven received, nothing is stored)
    const p1 = await call('poll', { max: 5 });
    expect(seqs(p1)).toEqual([1, 2, 3, 4, 5]);
    keep(p1);
    // page 2 is asked for with page 1's cursor (proof that 1…5 arrived) — and its answer is lost
    const lost = await call('poll', { cursor: p1['cursor'], max: 5 });
    expect(seqs(lost)).toEqual([6, 7, 8, 9, 10]);
    // the Muse restarts without its cursor: the lost page comes again, exactly
    const again = await call('poll', { max: 5 });
    expect(seqs(again)).toEqual([6, 7, 8, 9, 10]);
    expect(again['items']).toEqual(lost['items']);
    keep(again);
    // it got page 2 this time but loses the cursor again: a cursor-less poll repeats it; seq says so
    const repeat = await call('poll', { max: 5 });
    expect(seqs(repeat).every((s) => received.has(s))).toBe(true);
    for (const item of repeat['items'] as { seq: string }[]) expect(JSON.stringify(item)).toBe(received.get(Number(item.seq)));
    // with the cursor it goes on: the rest, then nothing
    let cursor = again['cursor'] as string;
    for (;;) {
      const page = await call('poll', { cursor, max: 5 });
      keep(page);
      cursor = page['cursor'] as string;
      if (page['more'] !== true) break;
    }
    const all = [...received.keys()].sort((a, b) => a - b);
    expect(all).toEqual(Array.from({ length: all.length }, (_, k) => k + 1)); // 1 … n: no gap
    expect(all.length).toBeGreaterThanOrEqual(21); // 20 routine orders and the stop
    // the last cursor sent is now the stored position: a cursor-less poll has nothing new
    expect(await call('poll', { cursor })).toMatchObject({ items: [], more: false });
    expect(await call('poll')).toMatchObject({ items: [], more: false });
  });
});
