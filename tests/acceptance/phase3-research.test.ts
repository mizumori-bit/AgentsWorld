// Laws and inventions through the gateway (phase3-rules-m3, rules r14), in the G2 fixture world (whose laws are
// known to this test, not to a Muse): pA (body n/0/0, at the centre of s/0) assays the field next to it, sees a
// faint reaction there, observes none, partial and complete outcomes at its centre, invents a mill (accepted) and
// a broken one (rejected FLOW_END), APPLYs the mill, and sells it to pB (n/1/0) with a teach and a pay at after 0.
// pB sees the definition without its inventor's columns, APPLYs it at its own centre, then forgets it. At the end
// the world runs with its request port, and a gateway attached to it answers the research reads the same.
// Ticks are stepped by hand, all within the first day.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { contractIdOf, defIdOf, inventionIdOf } from '@mw/core';
import { FakeClock, WorldEngine, initWorld } from '@mw/engine';
import { EngineLink, GatewayStore, MuseGateway, PortLink, serveGateway } from '@mw/mcp';
import { SLOW_TEST_TIMEOUT_MS, onCleanup, tempDir } from './helpers.ts';
import { answerOf, expectPrincipalFacing, rawCall } from './phase2-helpers.ts';
import type { Answer } from './phase2-helpers.ts';

const SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url))) as { calendar: { ticksPerDay: string }; research: { reviewTicks: string; reviewPerStep: string } };
const A = 'n/0/0';
const B = 'n/1/0';
const DAY = Number(PARAMS.calendar.ticksPerDay);

type Item = { kind: string; attention?: string; event?: string; invention?: string | null; def?: string | null; detail?: any; contract?: string };
type Who = 'a' | 'b';

describe('laws and inventions through the gateway (phase3-rules-m3)', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('assay, experiment, invent, review, APPLY; sell the knowledge with a teach and a pay; forget; the attached gateway answers the same', async () => {
    const dir = join(tempDir('mw-research-'), 'world');
    initWorld(dir, { seed: SEED, params: PARAMS });
    const clock = new FakeClock();
    const engine = WorldEngine.open(dir, { fault: null, clock });
    const store = GatewayStore.open(dir, engine.worldId);
    const gw = new MuseGateway({ link: new EngineLink(engine), store, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
    const server = await serveGateway(gw);
    onCleanup(async () => {
      await server.close();
      gw.close();
      store.close();
      await engine.stop();
      engine.close();
    });
    const register = async (code: string): Promise<string> => answerOf((await rawCall(server.url, null, 1, 'register', { code })).body)['token'] as string;
    const tokens: Record<Who, string> = {
      a: await register(store.invite({ nowMs: 0, principalId: 'pA' }).code),
      b: await register(store.invite({ nowMs: 0, principalId: 'pB' }).code),
    };
    let id = 10;
    const raw = async (who: Who, name: string, args: object, fixedId: number): Promise<string> => {
      const body = (await rawCall(server.url, tokens[who], fixedId, name, args)).body;
      expectPrincipalFacing(body);
      return body;
    };
    const call = async (who: Who, name: string, args: object = {}): Promise<Answer> => answerOf(await raw(who, name, args, ++id));
    const cursors: Partial<Record<Who, string>> = {};
    const items = async (who: Who): Promise<Item[]> => {
      const out: Item[] = [];
      for (;;) {
        const c = cursors[who];
        const page = await call(who, 'poll', { max: 200, ...(c === undefined ? {} : { cursor: c }) });
        cursors[who] = page['cursor'] as string;
        out.push(...(page['items'] as Item[]));
        if (page['more'] !== true) return out;
      }
    };
    const research = (all: readonly Item[]): Item[] => all.filter((i) => i.kind === 'research');
    const tick = (): number => Number(engine.head().tick);
    const act = async (who: Who, key: string, actor: string, stages: { after: string; ops: object[] }[]): Promise<Answer> =>
      call(who, 'act', { command: { schema: 'command-v1', key, actor, expiresTick: String(tick() + 60), plan: stages } });
    const holds = async (who: Who): Promise<Record<string, string>> => (await call(who, 'get_self'))['self'].balances;
    const NA = { code: 'NOT_AVAILABLE', retryable: false };

    // the research topic of rules, and the attention: research items wake pA
    expect(String((await call('a', 'rules', { topic: 'research' }))['text'])).toContain('partial — took lists');
    expect(await call('a', 'set_attention', { key: 'att', attention: { daily: 'low', heard: 'notify', hungerWake: '3', orderDone: 'low', orderFailed: 'wake', routineStopped: 'wake', contract: 'notify', org: 'notify', research: 'wake' } })).toMatchObject({ code: 'ACCEPTED' });

    // 1. the field next to the centre: buy what the experiments need, walk there, ASSAY and EXPERIMENT (faint), walk back
    const view = (await call('a', 'observe'))['view'];
    const field = (view.sites as { x: string; y: string; kind: string }[]).find((s) => s.kind === 'field' && s.x === '29' && s.y === '10');
    expect(field).toBeDefined();
    expect(JSON.stringify(view)).not.toContain('grade');
    expect(
      await act('a', 'field', A, [
        { after: '0', ops: [{ kind: 'BUY', resource: 'ore', qty: '1' }, { kind: 'BUY', resource: 'grain', qty: '10' }, { kind: 'MOVE', toX: '29', toY: '10' }] },
        { after: '2', ops: [{ kind: 'ASSAY' }] },
        { after: '1', ops: [{ kind: 'EXPERIMENT', method: 'press', inputs: { ore: '1' } }] },
        { after: '1', ops: [{ kind: 'MOVE', toX: '30', toY: '10' }] },
      ]),
    ).toMatchObject({ code: 'ACCEPTED' });
    engine.step(6);
    const atField = research(await items('a'));
    expect(atField.map((i) => i.event)).toEqual(['assayed', 'observed']);
    expect(atField[0]).toMatchObject({ attention: 'wake', invention: null, def: null, detail: { x: '29', y: '10', kind: 'field', grade: '2' } });
    expect(atField[1]).toMatchObject({ detail: { method: 'press', place: 'field', x: '29', y: '10', inputs: { ore: '1' }, outcome: 'faint', took: [], short: [], times: '0', outputs: {}, finding: null } });

    // 2. at the centre: none, partial (short), complete (a finding)
    expect(
      await act('a', 'centre', A, [
        { after: '0', ops: [{ kind: 'BUY', resource: 'grain', qty: '10' }, { kind: 'EXPERIMENT', method: 'soak', inputs: { grain: '1' } }] },
        { after: '1', ops: [{ kind: 'EXPERIMENT', method: 'press', inputs: { grain: '4' } }] },
        { after: '1', ops: [{ kind: 'EXPERIMENT', method: 'grind', inputs: { grain: '9' } }] },
      ]),
    ).toMatchObject({ code: 'ACCEPTED' });
    engine.step(4);
    const observed = research(await items('a')).map((i) => i.detail);
    expect(observed.map((d) => d.outcome)).toEqual(['none', 'partial', 'complete']);
    expect(observed[1]).toMatchObject({ took: ['grain'], short: ['grain'], times: '0' });
    expect(observed[2]).toMatchObject({ place: 'centre', inputs: { grain: '9' }, times: '1', outputs: { ore: '2' }, finding: expect.stringMatching(/^[0-9a-f]{24}$/) });
    const mine = await call('a', 'get_research');
    expect(mine).toMatchObject({ code: 'OK', actorId: A, reviewing: [], decided: [], older: null, knows: [] });
    expect(mine['findings']).toEqual([{ actorId: A, findingId: observed[2].finding, method: 'grind', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, x: '30', y: '10', tick: expect.any(String) }]);

    // 3. invent: a mill from the finding, and a broken one (its flow leaves a grain over)
    const grind = { kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } };
    const opened = tick() + 1;
    expect(await call('a', 'invent', { key: 'mill', name: 'Wassermühle', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [grind] })).toMatchObject({ code: 'ACCEPTED', invention: inventionIdOf('pA', 'mill') });
    expect(await call('a', 'invent', { key: 'leaky', name: 'Leaky', place: 'centre', inputs: { grain: '10' }, outputs: { ore: '2' }, steps: [grind] })).toMatchObject({ code: 'ACCEPTED' });
    const decideTick = opened + Number(PARAMS.research.reviewTicks) + Number(PARAMS.research.reviewPerStep);
    const submitted = research(await items('a'));
    expect(submitted).toMatchObject([{ event: 'submitted', invention: inventionIdOf('pA', 'mill'), detail: { decideTick: String(decideTick) } }, { event: 'submitted' }]);
    const reviewing = (await call('a', 'get_research'))['reviewing'] as { name: string; status: string }[];
    expect(reviewing.map((i) => `${i.name}:${i.status}`).sort()).toEqual(['Leaky:reviewing', 'Wassermühle:reviewing']); // (in inventionId order)
    engine.step(decideTick - tick());
    const mill = defIdOf(inventionIdOf('pA', 'mill'));
    const decided = research(await items('a'));
    expect(decided).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'accepted', attention: 'wake', invention: inventionIdOf('pA', 'mill'), def: mill, detail: null }),
        expect.objectContaining({ event: 'rejected', invention: inventionIdOf('pA', 'leaky'), def: null, detail: [{ code: 'FLOW_END', step: null, detail: { left: { grain: '1', ore: '2' } } }] }),
      ]),
    );
    const decidedNow = await call('a', 'get_research');
    expect(decidedNow).toMatchObject({ reviewing: [], older: null });
    expect((decidedNow['decided'] as { name: string; status: string }[]).map((i) => `${i.name}:${i.status}`).sort()).toEqual(['Leaky:rejected', 'Wassermühle:accepted']);
    // one page at a time, and one proposal by its id
    const first = await call('a', 'get_research', { max: 1 });
    expect(first['older']).toBe((first['decided'] as { inventionId: string }[])[0]!.inventionId);
    expect(await call('a', 'get_research', { before: first['older'] })).toMatchObject({ code: 'OK', decided: [{}], older: null });
    expect(await call('a', 'get_invention', { invention: inventionIdOf('pA', 'leaky') })).toMatchObject({ code: 'OK', invention: { name: 'Leaky', status: 'rejected', reasons: [{ code: 'FLOW_END' }] } });
    expect(await raw('b', 'get_invention', { invention: inventionIdOf('pA', 'leaky') }, 8)).toBe(await raw('b', 'get_invention', { invention: `i/${'0'.repeat(24)}` }, 8));
    const knows = (await call('a', 'get_research'))['knows'];
    expect(knows).toEqual([{ actorId: A, defId: mill, tick: String(decideTick), via: 'invented', contract: null, name: 'Wassermühle', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' } }]);
    // the inventor sees every column of its definition
    expect(await call('a', 'get_definition', { def: mill })).toEqual({
      code: 'OK',
      retryable: false,
      tick: String(tick()),
      definition: { defId: mill, nameB64: Buffer.from('Wassermühle').toString('base64'), name: 'Wassermühle', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [grind], inventor: A, createdTick: String(decideTick), invention: inventionIdOf('pA', 'mill'), methods: ['grind'], flatSteps: '1' },
    });
    // pB: the definition does not exist for it, byte for byte; nor pA's research
    expect(await raw('b', 'get_definition', { def: mill }, 7)).toBe(await raw('b', 'get_definition', { def: `d/${'0'.repeat(24)}` }, 7));
    expect(await call('b', 'get_research', { actor: A })).toEqual(NA);

    // 4. APPLY the mill at the centre: 9 grain in, 2 ore out
    const before = await holds('a');
    expect(await act('a', 'apply', A, [{ after: '0', ops: [{ kind: 'APPLY', def: mill }] }])).toMatchObject({ code: 'ACCEPTED' });
    engine.step(1);
    const after = await holds('a');
    expect(BigInt(after['grain']!) - BigInt(before['grain']!)).toBe(-9n);
    expect(BigInt(after['ore']!) - BigInt(before['ore']!)).toBe(2n);

    // 5. sell the mill to pB: a teach and a pay, both at after 0 — they change hands in the tick it takes effect
    const sale = {
      key: 'sell-mill',
      parties: [A, B],
      acceptBy: String(tick() + 20),
      terms: [
        { kind: 'deposit', party: B, resource: 'coin', qty: '12' },
        { kind: 'pay', to: A, resource: 'coin', qty: '12', after: '0', onDelivery: null, onBreach: null },
        { kind: 'teach', from: A, to: B, def: mill, after: '0', spec: { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' } } },
      ],
    };
    const offered = await call('a', 'offer_contract', sale); // no allowGrant: a teach hands over no body
    expect(offered).toMatchObject({ code: 'ACCEPTED', contract: contractIdOf('pA', 'sell-mill') });
    const cid = offered['contract'] as string;
    const offer = (await items('b')).find((i) => i.kind === 'contract' && i.event === 'offered');
    expect(offer?.detail.terms[2]).toEqual(sale.terms[2]); // pB sees the id and the spec, nothing more
    const coinBefore = BigInt((await holds('a'))['coin']!);
    expect(await call('b', 'accept_contract', { key: 'buy-mill', contract: cid })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(1);
    expect((await call('b', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'completed', termState: ['done', 'paid', 'taught'] });
    expect(BigInt((await holds('a'))['coin']!) - coinBefore).toBe(12n);
    const taughtItems = (await items('b')).filter((i) => i.kind === 'contract' && i.event === 'taught');
    expect(taughtItems).toMatchObject([{ contract: cid, term: '2', detail: { def: mill, to: B } }]);
    expect((await items('a')).filter((i) => i.kind === 'contract' && i.event === 'taught')).toHaveLength(1);
    // pB knows it now: the visible columns only, no inventor, no time, no methods
    const seen = await call('b', 'get_definition', { def: mill });
    expect(seen).toMatchObject({ code: 'OK', definition: { defId: mill, name: 'Wassermühle', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [grind] } });
    expect(Object.keys(seen['definition']).sort()).toEqual(['defId', 'inputs', 'name', 'nameB64', 'outputs', 'place', 'steps']);
    expect((await call('b', 'get_research'))['knows']).toMatchObject([{ actorId: B, defId: mill, via: 'taught', contract: cid, name: 'Wassermühle' }]);
    expect((await call('b', 'get_research'))['findings']).toEqual([]);

    // 6. pB APPLYs it at its own centre (it buys the grain first), then forgets it: APPLY is then NOT_AVAILABLE
    const bBefore = await holds('b');
    expect(await act('b', 'b-apply', B, [{ after: '0', ops: [{ kind: 'BUY', resource: 'grain', qty: '5' }, { kind: 'APPLY', def: mill }] }])).toMatchObject({ code: 'ACCEPTED' });
    engine.step(1);
    expect(BigInt((await holds('b'))['ore']!) - BigInt(bBefore['ore']!)).toBe(2n);
    expect(await call('b', 'forget', { key: 'drop', def: mill })).toMatchObject({ code: 'ACCEPTED' });
    expect(await call('b', 'forget', { key: 'drop-again', def: mill })).toEqual(NA);
    expect(await call('b', 'get_definition', { def: mill })).toEqual(NA);
    expect(await act('b', 'b-apply-2', B, [{ after: '0', ops: [{ kind: 'BUY', resource: 'grain', qty: '9' }, { kind: 'APPLY', def: mill }] }])).toMatchObject({ code: 'ACCEPTED' });
    engine.step(1);
    expect((await items('b')).filter((i) => i.kind === 'order' && (i as { status?: string }).status === 'failed')).toMatchObject([{ orderKey: 'b-apply-2', reason: 'NOT_AVAILABLE' }]);
    expect(await call('a', 'get_definition', { def: mill })).toMatchObject({ code: 'OK', definition: { inventor: A } }); // the definition stays
    // pA drops its finding
    expect(await call('a', 'forget', { key: 'drop-finding', finding: observed[2].finding })).toMatchObject({ code: 'ACCEPTED' });
    expect((await call('a', 'get_research'))['findings']).toEqual([]);
    expect(tick()).toBeLessThan(DAY);

    // 7. the world runs with its request port; a gateway attached to it answers the research reads as this one does
    const pageArgs = { max: 1 };
    const older = answerOf(await raw('a', 'get_research', pageArgs, 9))['older'] as string;
    const reads: [Who, string, object][] = [
      ['a', 'get_research', {}],
      ['a', 'get_research', pageArgs],
      ['a', 'get_research', { before: older }],
      ['a', 'get_invention', { invention: inventionIdOf('pA', 'mill') }],
      ['b', 'get_invention', { invention: inventionIdOf('pA', 'mill') }],
      ['a', 'get_definition', { def: mill }],
      ['b', 'get_definition', { def: mill }],
      ['b', 'get_research', {}],
    ];
    const readsHere: string[] = [];
    for (const [i, [who, name, args]] of reads.entries()) readsHere.push(await raw(who, name, args, 100 + i));
    await engine.run({ intervalMs: 60_000 });
    const manifest = { worldId: engine.worldId, params: engine.manifest.params };
    const attached = new MuseGateway({ link: new PortLink(dir, manifest.worldId, manifest.params), store, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
    const attachedServer = await serveGateway(attached);
    onCleanup(async () => {
      await attachedServer.close();
      attached.close();
    });
    const via = async (who: Who, name: string, args: object, fixedId: number): Promise<string> => (await rawCall(attachedServer.url, tokens[who], fixedId, name, args)).body;
    const readsThere: string[] = [];
    for (const [i, [who, name, args]] of reads.entries()) readsThere.push(await via(who, name, args, 100 + i));
    expect(readsThere).toEqual(readsHere);
    expect(answerOf(readsThere[0]!)).toMatchObject({ code: 'OK', knows: [{ defId: mill, name: 'Wassermühle' }] });
    expect(await via('b', 'get_research', { actor: A }, 6)).toBe(await via('b', 'get_research', { actor: 'n/9/9' }, 6));
  });
});
