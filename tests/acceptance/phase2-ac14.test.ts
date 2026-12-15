// AC-14 at the gateway (phase2-gateway §5): two worlds that differ only in what pA may not know —
// how active another principal is, which gateway rows exist for others, the hidden laws of the world
// and another principal's research (phase3-rules-m3 §13) — give pA byte-identical HTTP answers to
// every tool. Both worlds have the same seed and world id; their Parameters differ only in what the
// laws are drawn from (research.lawPerMille, lawLossPerMille, maxLawQty), so the map, the qualities
// of the places and the NPCs are the same and the laws are not. Both gateways have the same cursor
// key and random source. Ticks are stepped by hand (no wall clock).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { defIdOf, genesis, inventionIdOf, makeWorldEnv } from '@mw/core';
import { WorldEngine, initWorld } from '@mw/engine';
import { EngineLink, GatewayStore, MuseGateway, serveGateway } from '@mw/mcp';
import type { GatewayServer } from '@mw/mcp';
import { SLOW_TEST_TIMEOUT_MS, onCleanup, tempDir } from './helpers.ts';
import { answerOf, expectPrincipalFacing, passableNeighbour, rawCall } from './phase2-helpers.ts';

const SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url)));
const WORLD_ID = 'w-ac14-gateway';
const KEY = new Uint8Array(32).fill(42);

type World = { engine: WorldEngine; store: GatewayStore; gw: MuseGateway; server: GatewayServer; url: string };

/** The Parameters of the busy world: other laws (drawn with other numbers), everything else the same. */
const OTHER_LAWS = { ...(PARAMS as object), research: { ...(PARAMS as { research: object }).research, lawPerMille: '1000', lawLossPerMille: '0', maxLawQty: '16' } };

/** Keys that would name a law or the quality of a place: no answer to pA carries one (pA never assays here). */
const HIDDEN_KEYS = ['"grade"', '"grades"', '"minGrade"', '"law"', '"laws"', '"lawPerMille"'];

async function world(params: unknown = PARAMS): Promise<World> {
  const dir = join(tempDir('mw-ac14-'), 'world');
  initWorld(dir, { seed: SEED, params, worldId: WORLD_ID });
  const engine = WorldEngine.open(dir, { fault: null });
  let n = 0;
  const random = (bytes: number): Uint8Array => new Uint8Array(createHash('sha512').update(`r${String(n++)}`).digest().subarray(0, bytes));
  const store = GatewayStore.open(dir, WORLD_ID, { random, cursorKey: KEY });
  const gw = new MuseGateway({ link: new EngineLink(engine), store, clock: { nowMs: () => 1_800_000_000_000 }, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
  const server = await serveGateway(gw);
  onCleanup(async () => {
    await server.close();
    gw.close();
    store.close();
    engine.close();
  });
  return { engine, store, gw, server, url: server.url };
}

async function register(w: World, principalId: string): Promise<string> {
  const { code } = w.store.invite({ nowMs: 0, principalId });
  return answerOf((await rawCall(w.url, null, 1, 'register', { code })).body)['token'] as string;
}

describe('AC-14 at the gateway: pA is told the same, whatever pB does', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('every tool answer to pA is byte-identical in a quiet world and in one where pB is busy', async () => {
    const quiet = await world();
    const busy = await world(OTHER_LAWS);
    const answers: { quiet: string[]; busy: string[] } = { quiet: [], busy: [] };
    let id = 100;
    // pA, the same script in both worlds; the answers are kept as the bytes on the wire
    const both = async (name: string, args: object = {}, tokens: { quiet: string; busy: string }): Promise<string> => {
      id += 1;
      const q = await rawCall(quiet.url, tokens.quiet, id, name, args);
      const b = await rawCall(busy.url, tokens.busy, id, name, args);
      answers.quiet.push(q.body);
      answers.busy.push(b.body);
      return q.body;
    };

    // registration first in both (same codes, same tokens); then pB joins the busy world only
    const pa = { quiet: await register(quiet, 'pA'), busy: await register(busy, 'pA') };
    expect(pa.quiet).toBe(pa.busy);
    const pb = await register(busy, 'pB');
    busy.store.invite({ nowMs: 0, label: 'a Muse nobody incarnated' });
    // another Muse is incarnated in the busy world (far away, in s/1): a body with its own experience
    const otherMuse = busy.store.invite({ nowMs: 0, label: 'another Muse' });
    const otherPrincipal = busy.store.principalFor(otherMuse.museId);
    expect(busy.engine.incarnate(otherPrincipal, 's/1').code).toBe('INCARNATED');
    const other = answerOf((await rawCall(busy.url, null, 1, 'register', { code: otherMuse.code })).body)['token'] as string;
    const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
    expect(answerOf((await rawCall(busy.url, other, 2, 'set_routine', { key: 'r', routine: { plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: b64('nobody hears this') }] }], maxRuns: '50', untilTick: '100000', stopIfHungerAtLeast: '50', everyTicks: '1', stopAfterFailures: '5' } })).body)['code']).toBe('ACCEPTED');
    // pB and the other Muse make a contract (phase3-rules-m1): a payment through escrow, and a grant of the
    // other Muse's body to pB. pA is no party: for pA the contract does not exist, nor the delegation.
    const deal = {
      key: 'deal',
      parties: ['n/1/0', 'm/1'],
      acceptBy: '500',
      terms: [
        { kind: 'grant', from: 'm/1', to: 'n/1/0', ops: ['cancel', 'command'], after: '0', until: '400' },
        { kind: 'deposit', party: 'n/1/0', resource: 'coin', qty: '5' },
        { kind: 'pay', to: 'm/1', resource: 'coin', qty: '5', after: '4', onDelivery: null, onBreach: null },
      ],
    };
    const offered = answerOf((await rawCall(busy.url, pb, 3, 'offer_contract', deal)).body);
    expect(offered).toMatchObject({ code: 'ACCEPTED', contract: expect.stringMatching(/^c\/[0-9a-f]{24}$/) });
    const cid = offered['contract'] as string;
    expect(answerOf((await rawCall(busy.url, other, 4, 'accept_contract', { key: 'yes', contract: cid, allowGrant: true })).body)['code']).toBe('ACCEPTED');
    // (the offer took one of pB's admissions of this tick: on to the next, in both worlds alike)
    quiet.engine.step(1);
    busy.engine.step(1);
    const nowhere = 'c/000000000000000000000000';
    // pB founds an organisation (phase3-rules-m2), admits the other Muse, which joins, and proposes a payment
    const steps = (n: number): void => {
      quiet.engine.step(n);
      busy.engine.step(n);
    };
    const founded = answerOf((await rawCall(busy.url, pb, 7, 'found_org', { key: 'guild', name: 'Far Guild', charter: { decision: 'head', votingTicks: '50' } })).body);
    expect(founded).toMatchObject({ code: 'ACCEPTED', org: expect.stringMatching(/^g\/[0-9a-f]{24}$/) });
    const orgId = founded['org'] as string;
    steps(1);
    expect(answerOf((await rawCall(busy.url, pb, 8, 'propose', { key: 'admit', org: orgId, action: { kind: 'admit', actor: 'm/1' } })).body)['code']).toBe('ACCEPTED');
    steps(1);
    expect(answerOf((await rawCall(busy.url, other, 9, 'join_org', { key: 'join', org: orgId })).body)['code']).toBe('ACCEPTED');
    const proposed = answerOf((await rawCall(busy.url, pb, 10, 'propose', { key: 'pay', org: orgId, action: { kind: 'pay', to: 'm/1', resource: 'coin', qty: '1' } })).body);
    expect(proposed).toMatchObject({ code: 'ACCEPTED', proposal: expect.stringMatching(/^q\/[0-9a-f]{24}$/) });
    const proposalId = proposed['proposal'] as string;
    steps(1);
    // pB researches (phase3-rules-m3): buys grain, observes a reaction at its centre and proposes a definition
    const T0 = Number(busy.engine.head().tick);
    const research = { schema: 'command-v1', key: 'pb-exp', actor: 'n/1/0', expiresTick: String(T0 + 50), plan: [{ after: '0', ops: [{ kind: 'BUY', resource: 'grain', qty: '10' }, { kind: 'EXPERIMENT', method: 'grind', inputs: { grain: '9' } }] }] };
    expect(answerOf((await rawCall(busy.url, pb, 12, 'act', { command: research })).body)['code']).toBe('ACCEPTED');
    steps(1);
    const pbObserved = answerOf((await rawCall(busy.url, pb, 13, 'get_research')).body);
    expect(pbObserved).toMatchObject({ code: 'OK', actorId: 'n/1/0' });
    const pbFinding = (pbObserved['findings'] as { method: string; inputs: object; outputs: object; findingId: string }[])[0];
    expect(pbFinding).toBeDefined();
    const mill = { key: 'mill', name: 'Far Mill', place: 'centre', inputs: pbFinding!.inputs, outputs: pbFinding!.outputs, steps: [{ kind: 'method', method: 'grind', inputs: pbFinding!.inputs, outputs: pbFinding!.outputs }] };
    expect(answerOf((await rawCall(busy.url, pb, 14, 'invent', mill)).body)).toMatchObject({ code: 'ACCEPTED', invention: inventionIdOf('pB', 'mill') });
    const pbMill = defIdOf(inventionIdOf('pB', 'mill'));
    const noDef = `d/${'0'.repeat(24)}`;
    steps(1);
    const noOrg = 'g/000000000000000000000000';
    const noProposal = 'q/000000000000000000000000';
    let pollCursor: string | undefined;

    let pbKey = 0;
    const pbActive = async (): Promise<void> => {
      // pB: commands that wait, then their cancels; refused requests; reads — none of it is pA's business
      // (a zero-length step: accepted, it fails when its stage runs — pB's body stays where it is)
      const T = Number(busy.engine.head().tick);
      const me = answerOf((await rawCall(busy.url, pb, 1, 'get_self')).body)['self'];
      // one command and its cancel per call, twice per tick: pB at its admission limit (4 per tick)
      for (let i = 0; i < 1; i++) {
        pbKey += 1;
        const body = `{"schema":"command-v1","key":"b${String(pbKey)}","actor":"n/1/0","expiresTick":"${String(T + 200)}","plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"${me.position.x}","toY":"${me.position.y}"}]},{"after":"40","ops":[{"kind":"WORK","site":"0,0"}]}]}`;
        expect(answerOf((await rawCall(busy.url, pb, 1, 'act', { command: body })).body)['code']).toBe('ACCEPTED');
        expect(answerOf((await rawCall(busy.url, pb, 2, 'cancel', { cancel: `{"schema":"cancel-v2","key":"x${String(pbKey)}","targetKey":"b${String(pbKey)}"}` })).body)['code']).toBe('ACCEPTED');
      }
      await rawCall(busy.url, pb, 3, 'act', { command: '{"schema":"command-v1","key":"bad"}' });
      await rawCall(busy.url, pb, 4, 'observe');
      await rawCall(busy.url, 'mwt_forged', 5, 'get_self');
      // the other Muse speaks, polls and reads its own experience
      await rawCall(busy.url, other, 6, 'say', { key: `o${String(pbKey)}`, text: 'far away' });
      await rawCall(busy.url, other, 7, 'poll', { max: 3 });
      await rawCall(busy.url, other, 8, 'get_experience', { from: '1', to: '5' });
    };

    for (let round = 0; round < 6; round++) {
      await pbActive();
      const self = answerOf(await both('get_self', {}, pa));
      const seen = answerOf(await both('observe', {}, pa));
      await both('rules', { topic: round % 2 === 0 ? 'overview' : 'limits' }, pa);
      const { x, y } = self['self'].position as { x: string; y: string };
      const to = passableNeighbour(seen['view'], x, y);
      const body = `{"schema":"command-v1","key":"a${String(round)}","actor":"n/0/0","expiresTick":"${String(Number(seen['tick']) + 50)}","plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"${to.x}","toY":"${to.y}"}]}]}`;
      await both('act', { command: body }, pa);
      await pbActive();
      await both('act', { command: body }, pa); // DUPLICATE
      await both('act', { command: body.replace('"expiresTick":"', '"expiresTick":"9') }, pa); // KEY_REUSED (same key, another body)
      await both('act', { command: body.replace(`a${String(round)}`, `z${String(round)}`).replace('n/0/0', 'n/1/0') }, pa); // not pA's body
      await both('cancel', { cancel: `{"schema":"cancel-v2","key":"c${String(round)}","targetKey":"b1"}` }, pa); // pB's key, from pA
      await both('act', { command: '{"schema":"command-v1"' }, pa); // malformed
      // experience, speech and settings
      const polled = answerOf(await both('poll', { ...(pollCursor === undefined ? {} : { cursor: pollCursor }), max: 2 }, pa));
      pollCursor = polled['cursor'] as string;
      await both('poll', { max: 1 }, pa); // without a cursor: after the last items handed out
      await both('get_experience', { from: '1', to: '20' }, pa);
      await both('get_experience', { from: '1', to: '3', actor: 'm/1' }, pa); // the other Muse's body (busy) / nobody (quiet)
      await both('say', { key: `s${String(round)}`, text: `round ${String(round)}` }, pa);
      // contracts: pB's contract, one that exists nowhere, pA's (empty) list, the body delegated to pB
      await both('get_contract', { contract: cid }, pa);
      await both('get_contract', { contract: nowhere }, pa);
      await both('list_contracts', {}, pa);
      await both('observe', { actor: 'm/1' }, pa);
      await both('accept_contract', { key: `acc${String(round)}`, contract: cid }, pa);
      // organisations: pB's, one that exists nowhere, pB's proposal, pA's (empty) list, joining uninvited
      await both('get_org', { org: orgId }, pa);
      await both('get_org', { org: noOrg }, pa);
      await both('get_proposal', { proposal: proposalId }, pa);
      await both('get_proposal', { proposal: noProposal }, pa);
      await both('list_orgs', {}, pa);
      await both('join_org', { key: `join${String(round)}`, org: orgId }, pa);
      await both('vote', { key: `vote${String(round)}`, proposal: proposalId, vote: 'no' }, pa); // pB's proposal: a non-member learns nothing
      expect((await rawCall(busy.url, pa.busy, 9, 'get_org', { org: orgId })).body).toBe((await rawCall(busy.url, pa.busy, 9, 'get_org', { org: noOrg })).body);
      expect((await rawCall(busy.url, pa.busy, 9, 'get_proposal', { proposal: proposalId })).body).toBe((await rawCall(busy.url, pa.busy, 9, 'get_proposal', { proposal: noProposal })).body);
      // a non-party's get_contract is byte-identical to one for a contract that does not exist
      expect((await rawCall(busy.url, pa.busy, 9, 'get_contract', { contract: cid })).body).toBe((await rawCall(busy.url, pa.busy, 9, 'get_contract', { contract: nowhere })).body);
      // research: pA's own (empty, then its proposals), pB's body and definition (nothing), a forget of what pA does not know
      await both('get_research', {}, pa);
      await both('get_research', { actor: 'n/1/0' }, pa);
      await both('get_definition', { def: pbMill }, pa);
      await both('get_definition', { def: noDef }, pa);
      await both('get_invention', { invention: inventionIdOf('pB', 'mill') }, pa);
      await both('get_research', { before: inventionIdOf('pB', 'mill') }, pa);
      await both('get_research', { max: 1 }, pa);
      await both('forget', { key: `fg${String(round)}`, def: pbMill }, pa);
      if (round < 2) await both('invent', { key: `inv${String(round)}`, name: 'Hope', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [{ kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } }] }, pa); // no evidence: rejected
      if (round === 2) await both('offer_contract', { key: 'teach-what-i-lack', parties: ['n/0/0', 'n/1/0'], acceptBy: '9000', terms: [{ kind: 'teach', from: 'n/0/0', to: 'n/1/0', def: pbMill, after: '0', spec: null }] }, pa); // the offer does not look at what pA knows
      expect((await rawCall(busy.url, pa.busy, 9, 'get_definition', { def: pbMill })).body).toBe((await rawCall(busy.url, pa.busy, 9, 'get_definition', { def: noDef })).body);
      expect((await rawCall(busy.url, pa.busy, 9, 'get_research', { actor: 'n/1/0' })).body).toBe((await rawCall(busy.url, pa.busy, 9, 'get_research', { actor: 'n/9/9' })).body);
      expect((await rawCall(busy.url, pa.busy, 9, 'get_invention', { invention: inventionIdOf('pB', 'mill') })).body).toBe((await rawCall(busy.url, pa.busy, 9, 'get_invention', { invention: `i/${'0'.repeat(24)}` })).body);
      if (round === 1) await both('set_attention', { key: 'att', attention: { daily: 'notify', heard: 'wake', hungerWake: '2', orderDone: 'low', orderFailed: 'wake', routineStopped: 'wake', contract: 'wake', org: 'wake', research: 'wake' } }, pa);
      if (round === 2) await both('set_routine', { key: 'rt', routine: { plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: b64('mine') }] }], maxRuns: '4', untilTick: '1000', stopIfHungerAtLeast: '9', everyTicks: '2', stopAfterFailures: '2' } }, pa);
      quiet.engine.step(3);
      busy.engine.step(3);
      await both('get_self', {}, pa);
    }

    // the worlds really differ underneath: pB's contract ran (and pB really commands the other Muse's body)
    expect(quiet.engine.head().commitNo).not.toBe(busy.engine.head().commitNo);
    expect(answerOf((await rawCall(busy.url, pb, 5, 'get_contract', { contract: cid })).body)).toMatchObject({ code: 'OK', contract: { status: 'active', termState: ['granted', 'done', 'paid'] } });
    expect(answerOf((await rawCall(busy.url, pb, 6, 'observe', { actor: 'm/1' })).body)).toMatchObject({ code: 'OK', view: { actorId: 'm/1' } });
    expect(answerOf((await rawCall(busy.url, pb, 11, 'get_org', { org: orgId })).body)).toMatchObject({ code: 'OK', org: { status: 'active', name: 'Far Guild', members: [{ actor: 'n/1/0' }, { actor: 'm/1' }] } });
    // the laws differ (and pB's research ran on them); the map and the qualities of the places do not
    const lawsOf = (params: unknown): string => JSON.stringify(genesis(makeWorldEnv(SEED, params as never)).state.rows('law'));
    const sitesOf = (params: unknown): string => JSON.stringify(genesis(makeWorldEnv(SEED, params as never)).state.rows('site'));
    expect(lawsOf(OTHER_LAWS)).not.toBe(lawsOf(PARAMS));
    expect(sitesOf(OTHER_LAWS)).toBe(sitesOf(PARAMS));
    expect(answerOf((await rawCall(busy.url, pb, 15, 'get_research')).body)).toMatchObject({ code: 'OK', decided: [{ name: 'Far Mill', status: 'accepted', def: pbMill }] });
    expect(answers.quiet.length).toBeGreaterThan(50);
    for (let i = 0; i < answers.quiet.length; i++) {
      expect(answers.busy[i], `answer ${String(i)}`).toBe(answers.quiet[i]);
      expectPrincipalFacing(answers.quiet[i]!);
      // observe, get_self, the sites in sight, the rules, the experience: no law, no quality of a place
      for (const key of HIDDEN_KEYS) expect(answers.quiet[i], `answer ${String(i)}: ${key}`).not.toContain(key);
    }
    // and pA's answers are what they should be
    const codes = answers.quiet.map((b) => answerOf(b)['code']);
    expect(codes.filter((c) => c === 'ACCEPTED')).toHaveLength(6 + 6 + 2 + 2 + 1); // moves, says, settings, inventions, the teach offer
    expect(codes.filter((c) => c === 'DUPLICATE')).toHaveLength(6);
    expect(codes).toContain('KEY_REUSED');
    expect(codes).toContain('NOT_AVAILABLE');
    expect(codes).toContain('INVALID_DECLARATION');
    // pA's own experience arrived: its orders (moves, says, the routine's) and the routine's stop
    const items = answers.quiet.map((b) => answerOf(b)).filter((a) => a['code'] === 'OK' && Array.isArray(a['items'])).flatMap((a) => a['items'] as any[]);
    expect(items.some((i) => i.kind === 'order' && i.routine === true)).toBe(true);
    expect(items.every((i) => i.actorId === 'n/0/0')).toBe(true);
    // what pA sees of others stayed the same: the people of s/0, never pB's body or the other Muse in s/1
    const seen = answers.quiet.map((b) => answerOf(b)).filter((a) => a['code'] === 'OK' && a['view'] !== undefined);
    expect(seen.length).toBeGreaterThan(0);
    for (const a of seen) {
      const ids = (a['view'].bodies as { actorId: string }[]).map((b) => b.actorId);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.every((id) => id.startsWith('n/0/') && id !== 'n/0/0')).toBe(true);
      expect(ids).toEqual([...ids].sort());
      expect(a['view'].map).toBeUndefined();
    }
  });

  it('a body that comes into sight does appear — the answers then differ, as they should', async () => {
    const near = await world();
    const far = await world();
    const pa = { near: await register(near, 'pA'), far: await register(far, 'pA') };
    // another Muse: born at the centre of s/0, where pA's body stands — or in s/1, out of sight
    const nearMuse = near.store.invite({ nowMs: 0, label: 'neighbour' });
    const farMuse = far.store.invite({ nowMs: 0, label: 'stranger' });
    const inc = near.engine.incarnate(near.store.principalFor(nearMuse.museId), 's/0');
    expect(inc).toMatchObject({ code: 'INCARNATED', actorId: 'm/1' });
    expect(far.engine.incarnate(far.store.principalFor(farMuse.museId), 's/1').code).toBe('INCARNATED');
    const observe = async (w: World, token: string): Promise<any> => answerOf((await rawCall(w.url, token, 7, 'observe')).body);
    const a = await observe(near, pa.near);
    const b = await observe(far, pa.far);
    const centre = near.engine.head(); // (only to show the worlds are at the same tick)
    expect(a['tick']).toBe(centre.tick);
    expect(a['view'].bodies).toContainEqual({ actorId: 'm/1', x: a['view'].position.x, y: a['view'].position.y });
    expect((b['view'].bodies as { actorId: string }[]).some((x) => x.actorId === 'm/1')).toBe(false);
    expect((a['view'].bodies as { actorId: string }[]).some((x) => x.actorId === 'n/0/0')).toBe(false); // never itself
    // the neighbour steps away and stays in sight, at its new place
    const token = answerOf((await rawCall(near.url, null, 1, 'register', { code: nearMuse.code })).body)['token'] as string;
    const view = answerOf((await rawCall(near.url, token, 2, 'observe')).body)['view'];
    const to = passableNeighbour(view, view.position.x, view.position.y);
    const step = `{"schema":"command-v1","key":"step","actor":"m/1","expiresTick":"500","plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"${to.x}","toY":"${to.y}"}]}]}`;
    expect(answerOf((await rawCall(near.url, token, 3, 'act', { command: step })).body)['code']).toBe('ACCEPTED');
    near.engine.step(5);
    expect((await observe(near, pa.near))['view'].bodies).toContainEqual({ actorId: 'm/1', x: to.x, y: to.y });
  });
});
