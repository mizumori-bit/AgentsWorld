// g2 worlds (Phase 1) through the CLI: storage, engine, archive/restore/verify, a principal
// steering its external NPC, and what a principal is allowed to observe (profile v2 §8.3).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS, mw, ok, tempDir } from './helpers.ts';

// every test drives the `mw` executable many times: the slow-test timeout, not the 60 s default
const slow = { timeout: SLOW_TEST_TIMEOUT_MS };
const shared = mkdtempSync(join(tmpdir(), 'mw-g2-'));
const W = join(shared, 'world');
let dayOne: Record<string, any>;

afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

beforeAll(async () => {
  await ok('init', '--fixture', 'G2', '--dir', W, '--world-id', 'w-g2');
  dayOne = await ok('step', '--dir', W, '--count', '144'); // one world-day (ticksPerDay 144)
}, SLOW_TEST_TIMEOUT_MS);

type Dump = { state: Record<string, [any, any][]>; control: Record<string, [any, any][]> };

/**
 * Step one tick at a time until the receipt of key is terminal: the NPCs' own orders share the
 * tick budget, so a principal's job may be deferred for a few ticks (congestion, profile v2 §12).
 */
async function untilDone(dir: string, key: string): Promise<Record<string, any>> {
  for (let i = 0; i < 40; i++) {
    await ok('step', '--dir', dir, '--count', '1');
    const r = (await ok('receipt', '--dir', dir, '--as', 'pA', '--key', key))['receipt'];
    if (r.status !== 'accepted' && r.status !== 'deferred' && r.status !== 'waiting') return r;
  }
  throw new Error(` did not finish within 40 ticks`);
}
const rows = (dump: Dump, table: string): any[] => (dump.state[table] ?? dump.control[table] ?? []).map(([, row]) => row);

describe('a g2 world in storage, engine and CLI', slow, () => {
  it('init --fixture G2 makes a g2 world; a world-day of steps runs the NPCs, the markets and the daily job', async () => {
    expect(dayOne).toMatchObject({ code: 'TICKED', ticks: '144', tickAfter: '144' });
    const dump = (await ok('inspect', '--dir', W)) as unknown as Dump & { manifest: Record<string, any>; head: Record<string, any> };
    expect(dump.manifest.params.schema).toMatch(/^g2-params-v\d+$/);
    // the g2 table set, empty tables included
    expect(Object.keys(dump.state).sort()).toEqual(['actor', 'balance', 'body', 'cell', 'law', 'ledger', 'market', 'npc', 'population', 'settlement', 'site', 'vital']);
    expect(Object.keys(dump.control).sort()).toEqual(['authority', 'belief', 'board', 'clock', 'contract', 'counters', 'decision', 'def', 'exp', 'finding', 'inbox', 'invention', 'job', 'know', 'mind', 'muse', 'order', 'org', 'principal', 'proposal', 'rules']);
    expect(rows(dump, 'settlement').length).toBe(3);
    expect(rows(dump, 'npc').length).toBe(24);
    // the NPCs thought and acted on their own: mind orders exist, and the day-1 job ran (grain was eaten)
    expect(rows(dump, 'order').filter((o) => o.issuer[0] === 'sys/mind').length).toBeGreaterThan(0);
    expect(Number(rows(dump, 'ledger').find((l) => l.resource === 'grain').sinks.eat)).toBeGreaterThan(0);
    expect(dump.head).toMatchObject({ tick: '144', commitNo: '144', lastAccept: '0' });
  });

  it('verify re-runs every commit (the think phase included); archive, restore and verify the copy; replay to a tick', async () => {
    expect(await ok('verify', '--dir', W)).toMatchObject({ code: 'VERIFIED', verifiedCommits: '145', storedState: 'matches' });
    const archive = join(tempDir(), 'archive');
    const archived = await ok('archive', '--dir', W, '--out', archive);
    expect(archived).toMatchObject({ code: 'OK', lastCommitNo: '144', tick: '144' });
    const restored = join(tempDir(), 'restored');
    expect(await ok('restore', '--archive', archive, '--into', restored)).toMatchObject({ worldId: 'w-g2', commits: '145', head: { tick: '144' } });
    expect(await ok('verify', '--dir', restored)).toMatchObject({ code: 'VERIFIED', storedState: 'matches' });
    expect(await ok('verify', '--archive', archive)).toMatchObject({ code: 'VERIFIED', verifiedCommits: '145' });
    const [a, b] = await Promise.all([ok('inspect', '--dir', W), ok('inspect', '--dir', restored)]);
    expect(b['head']).toEqual(a['head']);
    expect(await ok('replay', '--archive', archive, '--at-tick', '72')).toMatchObject({ head: { tick: '72' } });
    // the restored copy goes on exactly like the original
    await Promise.all([ok('step', '--dir', W, '--count', '3'), ok('step', '--dir', restored, '--count', '3')]);
    const [a2, b2] = await Promise.all([ok('inspect', '--dir', W), ok('inspect', '--dir', restored)]);
    expect(b2['head']).toEqual(a2['head']);
    // snapshot, metrics and a replay from the snapshot work on g2 too
    const snap = join(tempDir(), 's.json');
    await ok('snapshot', '--dir', W, '--out', snap);
    expect(await ok('replay', '--dir', W, '--from-snapshot', snap)).toMatchObject({ basis: 'snapshot', appliedCommits: '0' });
    expect((await ok('metrics', '--dir', W))['counts'].commits).toBe('148');
  });
});

describe('a principal steering its external NPC (pA controls n/0/0)', slow, () => {
  it('WORK at a field and SELL at the market, through submit; the NPC never moves by itself', async () => {
    const dir = join(tempDir(), 'world');
    await ok('init', '--fixture', 'G2', '--dir', dir);
    const dump = (await ok('inspect', '--dir', dir)) as unknown as Dump;
    const centre = rows(dump, 'settlement').find((s) => s.settlementId === 's/0');
    const near = rows(dump, 'site').find(
      (s) => s.kind === 'field' && Math.abs(Number(s.x) - Number(centre.x)) + Math.abs(Number(s.y) - Number(centre.y)) === 1,
    );
    expect(near, 'a field next to the centre of s/0').toBeDefined();
    const before = await ok('observe', '--dir', dir, '--as', 'pA');
    expect(before['actors']).toEqual([
      expect.objectContaining({ actorId: 'n/0/0', position: { x: centre.x, y: centre.y } }),
    ]);
    const qty = (o: Record<string, any>, r: string): number => Number(o['actors'][0].balances.find((b: { resource: string }) => b.resource === r).qty);
    const files = tempDir();
    const file = (name: string, body: unknown): string => {
      const path = join(files, `${name}.json`);
      writeFileSync(path, JSON.stringify(body));
      return path;
    };
    // step onto the field, then work it (the NPC holds a tool: yieldField + toolBonus); under r9 a body does one
    // MOVE / WORK / CRAFT a stage, and the stage after a MOVE waits ticksPerStep = 2 ticks (phase2-rules-m3 §3.4)
    const work = {
      schema: 'command-v1',
      key: 'work-1',
      actor: 'n/0/0',
      expiresTick: '50',
      plan: [
        { after: '0', ops: [{ kind: 'MOVE', toX: near.x, toY: near.y }] },
        { after: '2', ops: [{ kind: 'WORK', site: `${near.x},${near.y}` }] },
      ],
    };
    expect(await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('work', work))).toMatchObject({ code: 'ACCEPTED', receipt: { key: 'work-1', principalSeq: '1', status: 'accepted' } });
    expect(await untilDone(dir, 'work-1')).toMatchObject({ status: 'completed', deltaCount: '2', reason: null });
    const worked = await ok('observe', '--dir', dir, '--as', 'pA');
    expect(worked['actors'][0].position).toEqual({ x: near.x, y: near.y });
    expect(qty(worked, 'grain') - qty(before, 'grain')).toBe(6); // yieldField 4 + toolBonus 2

    // back to the centre and sell two grain at the market's bid
    const market = rows((await ok('inspect', '--dir', dir)) as unknown as Dump, 'market').find((m) => m.settlementId === 's/0');
    const bid = Math.max(1, Math.floor((Number(market.prices.grain) * 900) / 1000));
    const sell = { schema: 'command-v1', key: 'sell-1', actor: 'n/0/0', expiresTick: '50', plan: [{ after: '0', ops: [{ kind: 'MOVE', toX: centre.x, toY: centre.y }, { kind: 'SELL', resource: 'grain', qty: '2' }] }] };
    expect(await ok('submit', '--dir', dir, '--as', 'pA', '--file', file('sell', sell))).toMatchObject({ code: 'ACCEPTED', receipt: { principalSeq: '2' } });
    expect(await untilDone(dir, 'sell-1')).toMatchObject({ status: 'completed' });
    const sold = await ok('observe', '--dir', dir, '--as', 'pA');
    expect(sold['actors'][0].position).toEqual({ x: centre.x, y: centre.y });
    expect(qty(worked, 'grain') - qty(sold, 'grain')).toBe(2);
    expect(qty(sold, 'coin') - qty(worked, 'coin')).toBe(2 * bid);

    // pB cannot steer pA's NPC, and the internal NPCs are steered by nobody
    const foreign = { ...sell, key: 'f-1' };
    expect((await mw('submit', '--dir', dir, '--as', 'pB', '--file', file('f1', foreign))).stdout).toBe('{"code":"NOT_AVAILABLE","retryable":false}\n');
    const internal = { ...sell, key: 'f-2', actor: 'n/0/1' };
    expect((await mw('submit', '--dir', dir, '--as', 'pA', '--file', file('f2', internal))).stdout).toBe('{"code":"NOT_AVAILABLE","retryable":false}\n');
    // an external NPC is not moved by any Controller: a day later it still stands where pA left it
    await ok('step', '--dir', dir, '--count', '150');
    expect((await ok('observe', '--dir', dir, '--as', 'pA'))['actors'][0].position).toEqual({ x: centre.x, y: centre.y });
    expect(await ok('verify', '--dir', dir)).toMatchObject({ code: 'VERIFIED', storedState: 'matches' });
  });
});

describe('what a principal observes in a g2 world (profile v2 §8.3)', slow, () => {
  it('its own actors only (position, the five balances), its receipts and the tick — nothing about others, markets or internal ids', async () => {
    const seen = await ok('observe', '--dir', W, '--as', 'pA');
    expect(Object.keys(seen).sort()).toEqual(['actors', 'code', 'receipts', 'retryable', 'tick']);
    expect(seen['actors']).toHaveLength(1);
    const actor = seen['actors'][0];
    expect(Object.keys(actor).sort()).toEqual(['actorId', 'balances', 'position']);
    expect(actor.actorId).toBe('n/0/0');
    expect(actor.balances.map((b: { resource: string }) => b.resource)).toEqual(['coin', 'grain', 'ore', 'tools', 'wood']);
    const text = JSON.stringify(seen);
    for (const hidden of ['n/0/1', 'n/1/0', 's/0', 's/1', 'pB', 'prices', 'market', 'belief', 'board', 'population', 'hunger', 'fatigue', 'traits', 'commitNo', 'lastAccept', 'logHead', 'stateRoot', 'm/', 'grade', 'law', 'finding', 'invention']) {
      expect(text, hidden).not.toContain(hidden);
    }
    // another principal's NPC, an internal NPC, a settlement, an unknown actor: one and the same refusal
    for (const actorId of ['n/1/0', 'n/0/1', 's/0', 'n/9/9']) {
      const r = await mw('observe', '--dir', W, '--as', 'pA', '--actor', actorId);
      expect({ exit: r.exit, stdout: r.stdout }, actorId).toEqual({ exit: 2, stdout: '{"code":"NOT_AVAILABLE","retryable":false}\n' });
    }
    expect((await mw('observe', '--dir', W, '--as', 'sys/mind')).stdout).toBe('{"code":"NOT_AVAILABLE","retryable":false}\n');
  });
});
