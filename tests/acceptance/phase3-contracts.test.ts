// Contracts and delegation through the gateway (phase3-rules-m1 and m1b, rules r12): two Muses — pA's
// body n/0/0 and pB's body n/1/0 — and a third, C, who is party to nothing. An exchange through escrow
// swaps the goods; a loan whose repayment is never delivered is breached (recorded, nothing
// enforced) unless collateral is forfeited; a command grant lets pB move pA's body until pA revokes it
// (at once); a work grant lets pB walk it but not trade with it; the gateway's grant guard. C never
// sees any of it. Ticks are stepped by hand, all within the first day (no meal or tax in between).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { WorldEngine, initWorld } from '@mw/engine';
import { EngineLink, GatewayStore, MuseGateway, serveGateway } from '@mw/mcp';
import { SLOW_TEST_TIMEOUT_MS, onCleanup, tempDir } from './helpers.ts';
import { answerOf, expectPrincipalFacing, passableNeighbour, rawCall } from './phase2-helpers.ts';
import type { Answer } from './phase2-helpers.ts';

const SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const PARAMS = parseStrict(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url))) as { calendar: { ticksPerDay: string } };
const A = 'n/0/0';
const B = 'n/1/0';
const NOWHERE = 'c/000000000000000000000000';

type Item = { kind: string; attention?: string; actor?: string; contract?: string; event?: string; term?: string | null; detail?: unknown; orderKey?: string | null; status?: string; reason?: string | null };
type Who = 'a' | 'b' | 'c';

async function threeMuses(): Promise<{
  engine: WorldEngine;
  call: (who: Who, name: string, args?: object) => Promise<Answer>;
  raw: (who: Who, name: string, args?: object, fixedId?: number) => Promise<string>;
  items: (who: Who) => Promise<Item[]>;
  holds: (who: Who) => Promise<Record<string, string>>;
}> {
  const dir = join(tempDir('mw-contracts-'), 'world');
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
  expect(engine.incarnate(store.principalFor(third.museId), 's/2').code).toBe('INCARNATED');
  const tokens: Record<Who, string> = {
    a: await register(store.invite({ nowMs: 0, principalId: 'pA' }).code),
    b: await register(store.invite({ nowMs: 0, principalId: 'pB' }).code),
    c: await register(third.code),
  };
  let id = 10;
  // every answer is principal-facing: no Head field, no internal id; reads name no principal at all
  // (a receipt names its own principal, as every public receipt does)
  const raw = async (who: Who, name: string, args: object = {}, fixedId?: number): Promise<string> => {
    const body = (await rawCall(server.url, tokens[who], fixedId ?? ++id, name, args)).body;
    expectPrincipalFacing(body);
    if (['get_contract', 'list_contracts', 'observe', 'poll'].includes(name)) expect(body).not.toMatch(/"p[AB]"|pm-[0-9a-f]/);
    return body;
  };
  const call = async (who: Who, name: string, args: object = {}): Promise<Answer> => answerOf(await raw(who, name, args));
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
  const holds = async (who: Who): Promise<Record<string, string>> => (await call(who, 'get_self'))['self'].balances as Record<string, string>;
  return { engine, call, raw, items, holds };
}

const events = (items: readonly Item[], contract: string): string[] => items.filter((i) => i.kind === 'contract' && i.contract === contract).map((i) => `${String(i.event)}${i.term === null || i.term === undefined ? '' : `:${i.term}`}`);
const DAY = Number(PARAMS.calendar.ticksPerDay);

/** A labour step for a body: one MOVE to a passable neighbour (from an observe answer). */
function stepTo(view: Answer): { to: { x: string; y: string }; home: { x: string; y: string } } {
  const home = view['view'].position as { x: string; y: string };
  return { to: passableNeighbour(view['view'], home.x, home.y), home };
}

describe('contracts through the gateway (phase3-rules-m1, m1b)', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('an exchange through escrow: the offer reaches the other party (louder), the goods swap when it takes effect; C sees nothing', async () => {
    const { engine, call, raw, items, holds } = await threeMuses();
    const T = Number(engine.head().tick);
    const before = { a: await holds('a'), b: await holds('b') };
    const terms = [
      { kind: 'deposit', party: A, resource: 'coin', qty: '10' },
      { kind: 'deposit', party: B, resource: 'grain', qty: '3' },
      { kind: 'pay', to: B, resource: 'coin', qty: '10', after: '0', onDelivery: null, onBreach: null },
      { kind: 'pay', to: A, resource: 'grain', qty: '3', after: '0', onDelivery: null, onBreach: null },
    ];
    const offer = await call('a', 'offer_contract', { key: 'swap', parties: [A, B], acceptBy: String(T + 20), terms });
    expect(offer).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'contract', status: 'applied', key: 'swap' }, contract: expect.stringMatching(/^c\/[0-9a-f]{24}$/) });
    const cid = offer['contract'] as string;
    expect(await call('a', 'offer_contract', { key: 'swap', parties: [A, B], acceptBy: String(T + 20), terms })).toMatchObject({ code: 'DUPLICATE', contract: cid });

    // B learns of it from its experience — one level above its contract attention (notify by default) — reads it, accepts
    const offered = (await items('b')).find((i) => i.kind === 'contract' && i.event === 'offered');
    expect(offered).toMatchObject({ contract: cid, term: null, attention: 'wake', detail: { proposer: A, parties: [A, B], acceptBy: String(T + 20), terms } });
    expect(await call('b', 'get_contract', { contract: cid })).toMatchObject({ code: 'OK', contract: { contractId: cid, status: 'offered', accepted: [A], terms }, escrow: {} });
    expect(await call('b', 'list_contracts')).toMatchObject({ code: 'OK', contracts: [{ contractId: cid }] });
    // C, no party: the contract does not exist — byte for byte the answer for one that exists nowhere
    expect(await raw('c', 'get_contract', { contract: cid }, 7)).toBe(await raw('c', 'get_contract', { contract: NOWHERE }, 7));
    expect(answerOf(await raw('c', 'get_contract', { contract: cid }))).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('c', 'accept_contract', { key: 'mine-too', contract: cid })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('b', 'accept_contract', { key: 'yes', contract: cid })).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'accept', status: 'applied' } });

    engine.step(2);
    expect(Number(engine.head().tick)).toBeLessThan(DAY);
    const done = await call('a', 'get_contract', { contract: cid });
    expect(done).toMatchObject({ code: 'OK', contract: { status: 'completed', reason: null, termState: ['done', 'done', 'paid', 'paid'] } });
    expect(Object.values(done['escrow'] as Record<string, string>).every((q) => q === '0')).toBe(true);
    const after = { a: await holds('a'), b: await holds('b') };
    expect(BigInt(after.a['coin']!) - BigInt(before.a['coin']!)).toBe(-10n);
    expect(BigInt(after.a['grain']!) - BigInt(before.a['grain']!)).toBe(3n);
    expect(BigInt(after.b['coin']!) - BigInt(before.b['coin']!)).toBe(10n);
    expect(BigInt(after.b['grain']!) - BigInt(before.b['grain']!)).toBe(-3n);
    expect(events(await items('a'), cid)).toEqual(['accepted', 'activated', 'paid:2', 'paid:3', 'completed']);
    expect(events(await items('b'), cid)).toEqual(['accepted', 'activated', 'paid:2', 'paid:3', 'completed']);
    // C heard of none of it
    expect((await items('c')).some((i) => i.kind === 'contract')).toBe(false);
    expect(await call('c', 'list_contracts')).toMatchObject({ code: 'OK', contracts: [] });
  });

  it('a loan: paid out at once; the repayment is never delivered — breached, recorded, nothing enforced', async () => {
    const { engine, call, items, holds } = await threeMuses();
    const T = Number(engine.head().tick);
    const before = { a: await holds('a'), b: await holds('b') };
    const terms = [
      { kind: 'deposit', party: A, resource: 'coin', qty: '20' },
      { kind: 'pay', to: B, resource: 'coin', qty: '20', after: '0', onDelivery: null, onBreach: null },
      { kind: 'deliver', party: B, resource: 'coin', qty: '22', within: '6' },
      { kind: 'pay', to: A, resource: 'coin', qty: '22', after: '0', onDelivery: '2', onBreach: null },
    ];
    const cid = (await call('a', 'offer_contract', { key: 'loan', parties: [A, B], acceptBy: String(T + 20), terms }))['contract'] as string;
    // a payment beyond what comes in is refused, and the world says which rule (passed on unchanged)
    const greedy = await call('a', 'offer_contract', { key: 'greedy', parties: [A, B], acceptBy: String(T + 20), terms: [terms[0], { kind: 'pay', to: B, resource: 'coin', qty: '25', after: '0', onDelivery: null, onBreach: null }] });
    expect(greedy).toMatchObject({ code: 'INVALID_DECLARATION', detail: expect.stringContaining('conservation') });
    const late = await call('a', 'offer_contract', { key: 'late', parties: [A, B], acceptBy: String(T + 20), terms: [terms[0], terms[1], { ...terms[2], within: '99999' }, terms[3]] });
    expect(late).toMatchObject({ code: 'INVALID_DECLARATION', detail: expect.stringContaining('terms[2]') });
    expect(await call('b', 'accept_contract', { key: 'borrow', contract: cid })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(2);
    expect((await call('b', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'active', termState: ['done', 'paid', 'open', 'open'] });
    expect(BigInt((await holds('b'))['coin']!) - BigInt(before.b['coin']!)).toBe(20n);
    engine.step(8);
    expect(Number(engine.head().tick)).toBeLessThan(DAY);
    const ended = await call('a', 'get_contract', { contract: cid });
    expect(ended['contract']).toMatchObject({ status: 'completed', reason: 'BREACHED', termState: ['done', 'paid', 'breached', 'void'] });
    // nothing taken back: B keeps the coin, A is out of it — the breach is a record, for both to see
    expect(BigInt((await holds('a'))['coin']!) - BigInt(before.a['coin']!)).toBe(-20n);
    expect(BigInt((await holds('b'))['coin']!) - BigInt(before.b['coin']!)).toBe(20n);
    const seen = (await items('a')).filter((i) => i.kind === 'contract' && i.contract === cid);
    expect(seen.map((i) => `${String(i.event)}${i.term === null ? '' : `:${String(i.term)}`}`)).toEqual(['accepted', 'activated', 'paid:1', 'breached:2', 'void:3', 'completed']);
    expect(seen.at(-1)?.detail).toBe('BREACHED');
    expect(events(await items('b'), cid)).toContain('breached:2');
  });

  it('collateral (onBreach): returned when the loan is repaid in time, forfeited to the lender on breach', async () => {
    const { engine, call, items, holds } = await threeMuses();
    const T = Number(engine.head().tick);
    const loan = [
      { kind: 'deposit', party: A, resource: 'coin', qty: '30' },
      { kind: 'pay', to: B, resource: 'coin', qty: '30', after: '0', onDelivery: null, onBreach: null },
      { kind: 'deposit', party: B, resource: 'grain', qty: '3' },
      { kind: 'deliver', party: B, resource: 'coin', qty: '33', within: '8' },
      { kind: 'pay', to: A, resource: 'coin', qty: '33', after: '0', onDelivery: '3', onBreach: null },
      { kind: 'pay', to: A, resource: 'grain', qty: '3', after: '0', onDelivery: null, onBreach: '3' },
    ];
    const before = { a: await holds('a'), b: await holds('b') };
    const kept = (await call('a', 'offer_contract', { key: 'repaid', parties: [A, B], acceptBy: String(T + 20), terms: loan }))['contract'] as string;
    const lost = (await call('a', 'offer_contract', { key: 'forfeit', parties: [A, B], acceptBy: String(T + 20), terms: loan }))['contract'] as string;
    expect(await call('b', 'accept_contract', { key: 'k1', contract: kept })).toMatchObject({ code: 'ACCEPTED' });
    expect(await call('b', 'accept_contract', { key: 'k2', contract: lost })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(2);
    for (const cid of [kept, lost]) expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'active', termState: ['done', 'paid', 'done', 'open', 'open', 'open'] });
    // B repays the first loan in time (accepted before the deadline), and lets the second lapse
    expect(await call('b', 'fulfil', { key: 'repay', contract: kept, term: '3' })).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'fulfil', status: 'applied' } });
    engine.step(10);
    expect(Number(engine.head().tick)).toBeLessThan(DAY);
    expect((await call('a', 'get_contract', { contract: kept }))['contract']).toMatchObject({ status: 'completed', reason: null, termState: ['done', 'paid', 'done', 'delivered', 'paid', 'void'] });
    expect((await call('a', 'get_contract', { contract: lost }))['contract']).toMatchObject({ status: 'completed', reason: 'BREACHED', termState: ['done', 'paid', 'done', 'breached', 'void', 'paid'] });
    // A: lent 60, got 33 back and the forfeited grain; B: borrowed 60, repaid 33, lost its collateral of the second loan
    const after = { a: await holds('a'), b: await holds('b') };
    expect(BigInt(after.a['coin']!) - BigInt(before.a['coin']!)).toBe(-60n + 33n);
    expect(BigInt(after.a['grain']!) - BigInt(before.a['grain']!)).toBe(3n);
    expect(BigInt(after.b['coin']!) - BigInt(before.b['coin']!)).toBe(60n - 33n);
    expect(BigInt(after.b['grain']!) - BigInt(before.b['grain']!)).toBe(-3n);
    const b = await items('b');
    expect(events(b, kept)).toEqual(expect.arrayContaining(['delivered:3', 'paid:4', 'void:5', 'refunded', 'completed']));
    expect(b.find((i) => i.contract === kept && i.event === 'refunded')).toMatchObject({ detail: { resource: 'grain', qty: '3' } });
    expect(events(b, lost)).toEqual(expect.arrayContaining(['breached:3', 'void:4', 'paid:5', 'completed']));
  });

  it('a command grant: pB moves pA\'s body and sees through it; pA revokes — at once; pB\'s next stage and order fail; both get the order item', async () => {
    const { engine, call, items } = await threeMuses();
    const T = Number(engine.head().tick);
    const terms = [{ kind: 'grant', from: A, to: B, ops: ['cancel', 'command'], after: '0', until: '120' }];
    // handing over one's own body is never an accident: without allowGrant the gateway refuses, naming what would be given
    const guarded = await call('a', 'offer_contract', { key: 'lend-body', parties: [A, B], acceptBy: String(T + 20), terms });
    expect(guarded).toMatchObject({ code: 'INVALID_DECLARATION', reason: 'HANDS_OVER_BODY', grants: [{ term: '0', to: B, ops: ['cancel', 'command'], after: '0', until: '120' }] });
    const cid = (await call('a', 'offer_contract', { key: 'lend-body', parties: [A, B], acceptBy: String(T + 20), terms, allowGrant: true }))['contract'] as string;
    expect(await call('b', 'observe', { actor: A })).toEqual({ code: 'NOT_AVAILABLE', retryable: false }); // not yet
    expect(await call('b', 'accept_contract', { key: 'take', contract: cid })).toMatchObject({ code: 'ACCEPTED' }); // not B's body: no flag needed
    engine.step(2);
    expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'active', termState: ['granted'] });

    // pB sees what pA's body sees; C does not
    const seen = await call('b', 'observe', { actor: A });
    expect(seen).toMatchObject({ code: 'OK', view: { actorId: A } });
    expect(await call('c', 'observe', { actor: A })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    const { to, home } = stepTo(seen);
    // pB walks pA's body one step, and (40 ticks later) back
    const walk = {
      schema: 'command-v1',
      key: 'walk-a',
      actor: A,
      expiresTick: String(Number(seen['tick']) + 100),
      plan: [
        { after: '0', ops: [{ kind: 'MOVE', toX: to.x, toY: to.y }] },
        { after: '40', ops: [{ kind: 'MOVE', toX: home.x, toY: home.y }] },
      ],
    };
    expect(await call('b', 'act', { command: walk })).toMatchObject({ code: 'ACCEPTED', receipt: { key: 'walk-a' } });
    expect(await call('c', 'act', { command: { ...walk, key: 'walk-c' } })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    engine.step(4);
    expect((await call('a', 'get_self'))['self'].position).toEqual(to);

    // pA takes it back before the walk home: effective in the acceptance itself, before any tick
    expect(await call('a', 'revoke_grant', { key: 'enough', contract: cid, term: '0' })).toMatchObject({ code: 'ACCEPTED', receipt: { kind: 'revoke', status: 'applied' } });
    expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'active', termState: ['revoked'] });
    expect(await call('b', 'observe', { actor: A })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('b', 'act', { command: { ...walk, key: 'walk-b2' } })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    engine.step(1);
    expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'completed', termState: ['revoked'] }); // it ends at the next tick
    engine.step(40);
    expect(Number(engine.head().tick)).toBeLessThan(DAY);
    expect((await call('a', 'get_self'))['self'].position).toEqual(to);
    expect((await call('b', 'act', { command: walk }))['receipt']).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE', pc: '1' }); // pB's receipt
    // the order item: to pA's body (no key: not pA's order) and to pB's own body (with pB's key); both name the body moved
    const aItems = await items('a');
    expect(aItems.filter((i) => i.kind === 'order')).toMatchObject([{ actor: A, orderKey: null, routine: false, status: 'failed', reason: 'NOT_AVAILABLE' }]);
    expect(events(aItems, cid)).toEqual(['accepted', 'activated', 'granted:0', 'revoked:0', 'completed']);
    const bItems = await items('b');
    expect(bItems.filter((i) => i.kind === 'order')).toMatchObject([{ actorId: B, actor: A, orderKey: 'walk-a', status: 'failed', reason: 'NOT_AVAILABLE' }]);
    expect(events(bItems, cid)).toEqual(['offered', 'accepted', 'activated', 'granted:0', 'revoked:0', 'completed']);
    expect((await items('c')).some((i) => i.kind === 'contract' || i.kind === 'order')).toBe(false);
  });

  it('a work grant: pB may walk and work pA\'s body, never trade or give away with it; and cancel its own orders', async () => {
    const { engine, call, items, holds } = await threeMuses();
    const T = Number(engine.head().tick);
    const terms = [{ kind: 'grant', from: A, to: B, ops: ['cancel', 'work'], after: '0', until: '120' }];
    const refused = await call('a', 'offer_contract', { key: 'labour', parties: [A, B], acceptBy: String(T + 20), terms });
    expect(refused).toMatchObject({ reason: 'HANDS_OVER_BODY', detail: expect.stringContaining('make it walk and work (no giving away, selling or buying)') });
    const cid = (await call('a', 'offer_contract', { key: 'labour', parties: [A, B], acceptBy: String(T + 20), terms, allowGrant: true }))['contract'] as string;
    expect(await call('b', 'accept_contract', { key: 'hire', contract: cid })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(2);
    const seen = await call('b', 'observe', { actor: A });
    expect(seen).toMatchObject({ code: 'OK', view: { actorId: A } }); // a work grant also shows the body
    const { to } = stepTo(seen);
    const expiresTick = String(Number(seen['tick']) + 100);
    const order = (key: string, ops: object[]): object => ({ command: { schema: 'command-v1', key, actor: A, expiresTick, plan: [{ after: '0', ops }] } });
    // a labour plan goes; a plan that gives away, sells or buys is not pB's to give
    expect(await call('b', 'act', order('give', [{ kind: 'TRANSFER', to: B, resource: 'coin', qty: '5' }]))).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('b', 'act', order('sell', [{ kind: 'SELL', resource: 'grain', qty: '1' }]))).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await call('b', 'act', order('walk-say', [{ kind: 'MOVE', toX: to.x, toY: to.y }, { kind: 'SAY', textB64: Buffer.from('on my way').toString('base64') }]))).toMatchObject({ code: 'ACCEPTED' });
    const coin = (await holds('a'))['coin'];
    engine.step(3);
    expect((await call('a', 'get_self'))['self'].position).toEqual(to);
    expect((await holds('a'))['coin']).toBe(coin);
    // cancel: pB may cancel its own order to the body, whatever its plan
    const later = { command: { schema: 'command-v1', key: 'later', actor: A, expiresTick, plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: Buffer.from('soon').toString('base64') }] }, { after: '20', ops: [{ kind: 'SAY', textB64: Buffer.from('later').toString('base64') }] }] } };
    expect(await call('b', 'act', later)).toMatchObject({ code: 'ACCEPTED' });
    expect(await call('b', 'cancel', { cancel: { schema: 'cancel-v2', key: 'never-mind', targetKey: 'later' } })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(3);
    expect(Number(engine.head().tick)).toBeLessThan(DAY);
    const mine = (await items('b')).filter((i) => i.kind === 'order').map((i) => [i.actor, i.orderKey, i.status]);
    expect(mine).toEqual([[A, 'walk-say', 'completed'], [A, 'later', 'cancelled']]);
  });

  it('the grant guard on accepting: a contract that would hand over your body is refused without allowGrant, naming what it gives', async () => {
    const { engine, call } = await threeMuses();
    const T = Number(engine.head().tick);
    // pB asks for command over pA's body, with a little coin for it
    const terms = [
      { kind: 'deposit', party: B, resource: 'coin', qty: '5' },
      { kind: 'pay', to: A, resource: 'coin', qty: '5', after: '0', onDelivery: null, onBreach: null },
      { kind: 'grant', from: A, to: B, ops: ['command'], after: '10', until: '50' },
    ];
    const cid = (await call('b', 'offer_contract', { key: 'ask', parties: [A, B], acceptBy: String(T + 20), terms }))['contract'] as string; // not B's body: no flag
    const refused = await call('a', 'accept_contract', { key: 'ok', contract: cid });
    expect(refused).toMatchObject({ code: 'INVALID_DECLARATION', reason: 'HANDS_OVER_BODY', grants: [{ term: '2', to: B, ops: ['command'], after: '10', until: '50' }] });
    expect(String(refused['detail'])).toContain(`hands over your body ${A}`);
    engine.step(2);
    expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'offered', accepted: [B] });
    // with the flag, under the same key, it is accepted and takes effect
    expect(await call('a', 'accept_contract', { key: 'ok', contract: cid, allowGrant: true })).toMatchObject({ code: 'ACCEPTED' });
    engine.step(2);
    expect((await call('a', 'get_contract', { contract: cid }))['contract']).toMatchObject({ status: 'active', termState: ['done', 'paid', 'open'] });
  });
});
