// Organisations through the gateway (phase3-rules-m2, rules r14): pA (body n/0/0) founds a workshop
// under a majority charter, admits pB (n/1/0), who joins; both fund the treasury; votes pass, are
// voted down and expire; a wage is paid to C (m/1, not a member); the workshop offers C a contract,
// which C accepts and fulfils; pB leaves; pA dissolves it and gets the treasury. C never sees the
// organisation. Ticks are stepped by hand, all within the first day (no meal or tax in between).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { contractIdOf } from '@mw/core';
import { WorldEngine, initWorld } from '@mw/engine';
import { EngineLink, GatewayStore, MuseGateway, serveGateway } from '@mw/mcp';
import { SLOW_TEST_TIMEOUT_MS, onCleanup, tempDir } from './helpers.ts';
import { answerOf, expectPrincipalFacing, rawCall } from './phase2-helpers.ts';
import type { Answer } from './phase2-helpers.ts';

const SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url))) as { calendar: { ticksPerDay: string } };
const A = 'n/0/0';
const B = 'n/1/0';
const C = 'm/1';
const DAY = Number(PARAMS.calendar.ticksPerDay);

type Item = { kind: string; attention?: string; org?: string; event?: string; proposal?: string | null; detail?: unknown; contract?: string };
type Who = 'a' | 'b' | 'c';

async function threeMuses(): Promise<{
  engine: WorldEngine;
  call: (who: Who, name: string, args?: object) => Promise<Answer>;
  raw: (who: Who, name: string, args: object, fixedId: number) => Promise<string>;
  items: (who: Who) => Promise<Item[]>;
  coin: (who: Who) => Promise<bigint>;
}> {
  const dir = join(tempDir('mw-orgs-'), 'world');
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
  const register = async (code: string): Promise<string> => answerOf((await rawCall(server.url, null, 1, 'register', { code })).body)['token'] as string;
  const third = store.invite({ nowMs: 0, label: 'C' });
  expect(engine.incarnate(store.principalFor(third.museId), 's/2')).toMatchObject({ code: 'INCARNATED', actorId: C });
  const tokens: Record<Who, string> = {
    a: await register(store.invite({ nowMs: 0, principalId: 'pA' }).code),
    b: await register(store.invite({ nowMs: 0, principalId: 'pB' }).code),
    c: await register(third.code),
  };
  let id = 10;
  const raw = async (who: Who, name: string, args: object, fixedId: number): Promise<string> => {
    const body = (await rawCall(server.url, tokens[who], fixedId, name, args)).body;
    expectPrincipalFacing(body);
    if (['get_org', 'list_orgs', 'get_proposal', 'poll'].includes(name)) expect(body).not.toMatch(/"p[AB]"|pm-[0-9a-f]/);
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
  const coin = async (who: Who): Promise<bigint> => BigInt((await call(who, 'get_self'))['self'].balances.coin as string);
  return { engine, call, raw, items, coin };
}

const orgEvents = (items: readonly Item[], org: string): string[] => items.filter((i) => i.kind === 'org' && i.org === org).map((i) => String(i.event));
const fund = (key: string, actor: string, org: string, qty: string, tick: number): object => ({
  command: { schema: 'command-v1', key, actor, expiresTick: String(tick + 50), plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to: org, resource: 'coin', qty }] }] },
});

describe('organisations through the gateway (phase3-rules-m2)', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('found, invite, join, fund; majority votes pass, are voted down and expire; a wage; an org contract; leave; dissolve', async () => {
    const { engine, call, raw, items, coin } = await threeMuses();
    const tick = (): number => Number(engine.head().tick);
    const nowhere = 'g/000000000000000000000000';

    // found: the answer names the organisation; it is founding until the next tick
    const founded = await call('a', 'found_org', { key: 'shop', name: 'Hill Workshop', charter: { decision: 'majority', votingTicks: '30' } });
    expect(founded).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'org-found', status: 'applied' }, org: expect.stringMatching(/^g\/[0-9a-f]{24}$/) });
    const org = founded['org'] as string;
    expect(await call('a', 'get_org', { org })).toMatchObject({ code: 'OK', org: { status: 'founding', name: 'Hill Workshop', founder: A, head: A }, treasury: {} });
    engine.step(1);
    expect(await call('a', 'get_org', { org })).toMatchObject({ org: { status: 'active', members: [{ actor: A }] } });
    // C: the organisation does not exist — byte for byte the answer for one that exists nowhere
    expect(await raw('c', 'get_org', { org }, 7)).toBe(await raw('c', 'get_org', { org: nowhere }, 7));

    // invite pB: alone, pA's own yes is a majority — it passes at once and is carried out at the next tick
    const admit = await call('a', 'propose', { key: 'admit-b', org, action: { kind: 'admit', actor: B } });
    expect(admit).toMatchObject({ code: 'ACCEPTED', proposal: expect.stringMatching(/^q\/[0-9a-f]{24}$/) });
    engine.step(1);
    const invited = (await items('b')).find((i) => i.kind === 'org' && i.event === 'invited');
    expect(invited).toMatchObject({ org, attention: 'wake', detail: { nameB64: Buffer.from('Hill Workshop').toString('base64'), charter: { decision: 'majority', votingTicks: '30' }, members: [A] } });
    expect(await call('b', 'list_orgs')).toMatchObject({ code: 'OK', orgs: [], invitations: [{ org, name: 'Hill Workshop' }] });
    expect(await call('b', 'get_org', { org })).toEqual({ code: 'NOT_AVAILABLE', retryable: false }); // invited, not yet a member
    expect(await call('c', 'join_org', { key: 'gatecrash', org })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('b', 'join_org', { key: 'join', org })).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'org-join' } });
    expect((await call('b', 'get_org', { org }))['org']).toMatchObject({ members: [{ actor: A }, { actor: B }], invited: [] });

    // both fund the treasury with ordinary TRANSFERs
    expect(await call('a', 'act', fund('fund-a', A, org, '40', tick()))).toMatchObject({ code: 'ACCEPTED' });
    expect(await call('b', 'act', fund('fund-b', B, org, '20', tick()))).toMatchObject({ code: 'ACCEPTED' });
    engine.step(2);
    expect((await call('a', 'get_org', { org }))['treasury']).toMatchObject({ coin: '60' });

    // majority of two: pA's yes alone is not enough; pB's vote is asked for (louder) and decides
    const T = tick();
    const wage = await call('a', 'propose', { key: 'wage-c', org, action: { kind: 'wage', to: C, resource: 'coin', qty: '5', everyTicks: '4', untilTick: String(T + 13) } });
    const wageId = wage['proposal'] as string;
    expect((await call('a', 'get_proposal', { proposal: wageId }))['proposal']).toMatchObject({ status: 'open', votes: { [A]: 'yes' } });
    expect((await items('b')).find((i) => i.event === 'proposed' && i.proposal === wageId)).toMatchObject({ attention: 'wake' });
    expect(await call('b', 'vote', { key: 'yes-wage', proposal: wageId, vote: 'yes' })).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'org-vote' } });
    expect((await call('a', 'get_proposal', { proposal: wageId }))['proposal']).toMatchObject({ status: 'passed' });
    // a vote that comes too late: a member is told why; C, no member, gets the bare refusal
    expect(await call('a', 'vote', { key: 'late-yes', proposal: wageId, vote: 'yes' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false, detail: 'the proposal is already passed', status: 'passed' });
    expect(await call('c', 'vote', { key: 'meddle', proposal: wageId, vote: 'no' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    // voted down: half or more saying no rejects it
    const greedy = (await call('a', 'propose', { key: 'pay-me', org, action: { kind: 'pay', to: A, resource: 'coin', qty: '50' } }))['proposal'] as string;
    await call('b', 'vote', { key: 'no-pay', proposal: greedy, vote: 'no' });
    expect((await call('a', 'get_proposal', { proposal: greedy }))['proposal']).toMatchObject({ status: 'rejected', reason: 'VOTED_DOWN' });
    expect(await call('b', 'vote', { key: 'no-again', proposal: greedy, vote: 'no' })).toMatchObject({ code: 'NOT_AVAILABLE', detail: 'the proposal is already rejected' });
    // left alone, a proposal expires at its deadline
    const ignored = (await call('a', 'propose', { key: 'head-b', org, action: { kind: 'head', actor: B } }))['proposal'] as string;

    // the wage: set at the next tick, paid every 4 ticks to C (not a member), from the treasury
    const cBefore = await coin('c');
    engine.step(1);
    expect((await call('a', 'get_proposal', { proposal: wageId }))['proposal']).toMatchObject({ status: 'executed' });
    expect((await call('a', 'get_org', { org }))['org']).toMatchObject({ wages: [{ wageId: '0', to: C, qty: '5', everyTicks: '4' }] });
    engine.step(16);
    const paid = (await items('c')).filter((i) => i.kind === 'org' && i.event === 'wagePaid');
    expect(paid.length).toBe(3);
    expect(paid[0]).toMatchObject({ org, detail: { wageId: '0', to: C, resource: 'coin', qty: '5' } });
    expect((await coin('c')) - cBefore).toBe(15n);
    expect(orgEvents(await items('a'), org)).toEqual(expect.arrayContaining(['wagePaid', 'wageEnded']));
    expect((await call('a', 'get_org', { org }))['org']).toMatchObject({ wages: [] });
    expect((await call('a', 'get_org', { org }))['treasury']).toMatchObject({ coin: '45' });
    // C, paid by it, still cannot see it
    expect(await call('c', 'get_org', { org })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('c', 'list_orgs')).toMatchObject({ orgs: [], invitations: [] });

    // the workshop offers C a contract: 10 coin from the treasury for a token delivery of 1 coin
    const offer = {
      parties: [org, C],
      acceptBy: String(tick() + 60),
      terms: [
        { kind: 'deposit', party: org, resource: 'coin', qty: '10' },
        { kind: 'deliver', party: C, resource: 'coin', qty: '1', within: '30' },
        { kind: 'pay', to: C, resource: 'coin', qty: '10', after: '0', onDelivery: '1', onBreach: null },
        { kind: 'pay', to: org, resource: 'coin', qty: '1', after: '0', onDelivery: '1', onBreach: null },
      ],
    };
    const hire = (await call('a', 'propose', { key: 'hire-c', org, action: { kind: 'offer', contract: offer } }))['proposal'] as string;
    await call('b', 'vote', { key: 'yes-hire', proposal: hire, vote: 'yes' });
    engine.step(1);
    const carried = (await call('b', 'get_proposal', { proposal: hire }))['proposal'];
    expect(carried).toMatchObject({ status: 'executed', contract: contractIdOf(org, hire) });
    const cid = carried.contract as string;
    expect((await items('c')).find((i) => i.kind === 'contract' && i.event === 'offered')).toMatchObject({ contract: cid, detail: { proposer: org } });
    expect(await call('b', 'get_contract', { contract: cid })).toMatchObject({ code: 'OK', contract: { proposer: org, status: 'offered' } }); // members see it
    expect(await call('c', 'accept_contract', { key: 'take-job', contract: cid })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(1);
    expect((await call('c', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'active' });
    expect(await call('c', 'fulfil', { key: 'done', contract: cid, term: '1' })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(2);
    expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'completed', reason: null, termState: ['done', 'delivered', 'paid', 'paid'] });
    expect((await call('a', 'get_org', { org }))['treasury']).toMatchObject({ coin: '36' });
    expect((await items('b')).filter((i) => i.kind === 'contract' && i.contract === cid).map((i) => i.event)).toEqual(expect.arrayContaining(['accepted', 'activated', 'delivered', 'paid', 'completed']));

    // the deadline: nobody voted on making pB head — rejected EXPIRED (the steps above passed it)
    engine.step(10);
    expect((await call('a', 'get_proposal', { proposal: ignored }))['proposal']).toMatchObject({ status: 'rejected', reason: 'EXPIRED' });

    // pB leaves (always allowed; its coin stays); pA, alone, dissolves and gets the whole treasury
    expect(await call('b', 'leave_org', { key: 'bye', org })).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'org-leave' } });
    expect((await items('a')).find((i) => i.kind === 'org' && i.event === 'left')).toMatchObject({ detail: { actor: B, reason: 'LEFT' } });
    expect(await call('b', 'get_org', { org })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    const aBefore = await coin('a');
    const end = (await call('a', 'propose', { key: 'close', org, action: { kind: 'dissolve' } }))['proposal'] as string;
    engine.step(1);
    expect(Number(engine.head().tick)).toBeLessThan(DAY);
    expect((await call('a', 'get_proposal', { proposal: end }))['proposal']).toMatchObject({ status: 'executed' });
    expect(await call('a', 'get_org', { org })).toMatchObject({ org: { status: 'dissolved' }, treasury: { coin: '0' } });
    expect((await coin('a')) - aBefore).toBe(36n);
    expect((await items('a')).find((i) => i.kind === 'org' && i.event === 'dissolved')).toMatchObject({ detail: { coin: '36' } });
    expect((await call('a', 'list_orgs'))['orgs']).toMatchObject([{ orgId: org, status: 'dissolved' }]); // within a day of its end
    // C never had an org item it should not: only the wage's
    expect((await items('c')).every((i) => i.kind !== 'org' || ['wagePaid', 'wageUnpaid', 'wageEnded'].includes(String(i.event)))).toBe(true);
  });
});
