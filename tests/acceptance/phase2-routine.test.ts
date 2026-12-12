// Rules r9 through the gateway (phase2-rules-m3 §3–§6): the pace checks on what a Muse sends, and a
// failing routine — spaced by everyTicks, its runs at most notify, stopped FAILING after
// stopAfterFailures runs in a row, the stop after the last run's item. Ticks stepped by hand.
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
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url))) as { laws: { ticksPerStep: string } };

async function muse(): Promise<{ engine: WorldEngine; call: (name: string, args?: object) => Promise<Answer> }> {
  const dir = join(tempDir('mw-r9-'), 'world');
  initWorld(dir, { seed: SEED, params: PARAMS });
  const engine = WorldEngine.open(dir, { fault: null });
  const store = GatewayStore.open(dir, engine.worldId);
  const gw = new MuseGateway({ link: new EngineLink(engine), store, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
  const server = await serveGateway(gw);
  onCleanup(async () => {
    await server.close();
    gw.close();
    store.close();
    engine.close();
  });
  const { code } = store.invite({ nowMs: 0, principalId: 'pA' });
  const token = answerOf((await rawCall(server.url, null, 1, 'register', { code })).body)['token'] as string;
  let id = 10;
  return { engine, call: async (name, args = {}) => answerOf((await rawCall(server.url, token, ++id, name, args)).body) };
}

describe('rules r9 at the gateway', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('the pace checks refuse two body ops in a stage and a stage too soon after a MOVE, naming the stage', async () => {
    const { call } = await muse();
    const self = (await call('get_self'))['self'];
    const { x, y } = self.position as { x: string; y: string };
    const site = `${x},${y}`;
    const order = (key: string, plan: object[]): object => ({ command: { schema: 'command-v1', key, actor: 'n/0/0', expiresTick: '500', plan } });
    const two = await call('act', order('two', [{ after: '0', ops: [{ kind: 'WORK', site }, { kind: 'WORK', site }] }]));
    expect(two).toMatchObject({ code: 'INVALID_DECLARATION', detail: expect.stringContaining('0') });
    const soon = await call('act', order('soon', [{ after: '0', ops: [{ kind: 'MOVE', toX: String(Number(x) + 1), toY: y }] }, { after: '1', ops: [{ kind: 'WORK', site }] }]));
    expect(Number(PARAMS.laws.ticksPerStep)).toBeGreaterThan(1);
    expect(soon).toMatchObject({ code: 'INVALID_DECLARATION', detail: expect.stringContaining('1') });
    // SELL, BUY, TRANSFER and SAY are not body ops: they may share a stage with one
    const fine = await call('act', order('fine', [{ after: '0', ops: [{ kind: 'SAY', textB64: Buffer.from('hi').toString('base64') }, { kind: 'SELL', resource: 'grain', qty: '1' }] }]));
    expect(fine['code']).toBe('ACCEPTED');
  });

  it('a failing routine: runs everyTicks apart, run items at most notify, FAILING after stopAfterFailures, the stop last', async () => {
    const { engine, call } = await muse();
    // WORK on a site the body does not stand on: every run fails
    const routine = { plan: [{ after: '0', ops: [{ kind: 'WORK', site: '0,0' }] }], maxRuns: '10', untilTick: '5000', stopIfHungerAtLeast: '50', everyTicks: '6', stopAfterFailures: '3' };
    expect((await call('set_routine', { key: 'r', routine }))['code']).toBe('ACCEPTED');
    engine.step(60);
    const page = await call('poll', { max: '50' });
    const items = page['items'] as { kind: string; tick: string; attention: string; routine?: boolean; status?: string; reason?: string; runs?: string }[];
    const runs = items.filter((i) => i.kind === 'order' && i.routine === true);
    expect(runs).toHaveLength(3);
    expect(runs.every((r) => r.status === 'failed' && r.attention === 'notify')).toBe(true); // orderFailed is wake by default: capped
    for (let k = 1; k < runs.length; k++) expect(Number(runs[k]!.tick) - Number(runs[k - 1]!.tick)).toBeGreaterThanOrEqual(6);
    const stop = items.find((i) => i.kind === 'routineStopped');
    expect(stop).toMatchObject({ reason: 'FAILING', runs: '3', attention: 'wake' });
    expect(items.indexOf(stop!)).toBeGreaterThan(items.indexOf(runs.at(-1)!));
    expect(page['wakeUnread']).toBe('0');
    expect((await call('get_self'))['self'].routine).toBeNull();
  });
});
