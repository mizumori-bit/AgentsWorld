// The gateway's own decisions (phase2-gateway §2–§4), against a fake world: who is asking
// (UNAUTHORIZED / NOT_INCARNATE), per-token rate limits (BUSY + retryAfterMs), how bodies reach the
// world, and the tool result shape.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalize, parseStrict } from '@mw/canon';
import { MAX_KNOWN, ORG_MAX_MEMBERS, ORG_MAX_PER_PRINCIPAL, contractIdOf, inventionIdOf } from '@mw/core';
import type { G2Params } from '@mw/core';
import { GatewayStore, MuseGateway, RULE_TOPICS, TOOL_SPECS, rulesText, toCallToolResult } from '../src/index.ts';
import type { Sight, WorldLink } from '../src/index.ts';

const PARAMS = parseStrict(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url))) as unknown as G2Params;

type Sent = { principalId: string; raw: string };

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const D_MILL = `d/${'a'.repeat(24)}`;
const D_KNOWN = `d/${'b'.repeat(24)}`;
const D_UNKNOWN = `d/${'c'.repeat(24)}`;
const I_MILL = `i/${'a'.repeat(24)}`;
const I_OLD = `i/${'d'.repeat(24)}`;
const MILL_STEPS = [
  { kind: 'use', def: D_KNOWN, times: '2' },
  { kind: 'use', def: D_UNKNOWN, times: '1' },
];
/** The definitions pA's bodies know, as the world shows them to pA: the mill pA invented (with the inventor's columns), and one it was taught. */
const DEFS: Record<string, object> = {
  [D_MILL]: { defId: D_MILL, nameB64: b64('Mühle'), place: 'centre', inputs: { grain: '18' }, outputs: { ore: '4' }, steps: MILL_STEPS, inventor: 'n/0/0', createdTick: '9', invention: `i/${'a'.repeat(24)}`, methods: ['grind'], flatSteps: '3' },
  [D_KNOWN]: { defId: D_KNOWN, nameB64: b64('Grinder'), place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [{ kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } }] },
};

function fakeLink(sent: Sent[]): WorldLink {
  return {
    mode: 'writer',
    worldId: 'w-1',
    params: PARAMS,
    dir: null,
    submit: (principalId, rawBody) => {
      const raw = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
      sent.push({ principalId, raw });
      if (raw.includes('"schema":"contract-v1"')) return Promise.resolve({ code: 'ACCEPTED', retryable: false, receipt: { kind: 'contract', status: 'applied' } } as never);
      if (raw.includes('"schema":"org-vote-v1"')) return Promise.resolve({ code: 'NOT_AVAILABLE', retryable: false });
      return Promise.resolve({ code: 'BUSY', retryable: true, retryAfterTick: '7' });
    },
    self: (principalId) => Promise.resolve(principalId === 'pA' ? ({ code: 'OK', retryable: false, tick: '3', self: { actorId: 'n/0/0' } } as never) : { code: 'NOT_AVAILABLE', retryable: false }),
    perceive: (principalId) => Promise.resolve(principalId === 'pA' ? ({ code: 'OK', retryable: false, tick: '3', view: { actorId: 'n/0/0', cells: [{ x: '2', y: '5', terrain: 'plains', passable: true }, { x: '3', y: '5', terrain: 'water', passable: false }, { x: '2', y: '6', terrain: 'forest', passable: true }, { x: '3', y: '6', terrain: 'mountain', passable: false }], map: { width: '48' } } } as never) : { code: 'NOT_AVAILABLE', retryable: false }),
    poll: (principalId, positions) =>
      Promise.resolve(
        principalId === 'pA' && positions.every(([a]) => a === 'n/0/0')
          ? { code: 'OK', retryable: false, tick: '3', items: [], positions: [['n/0/0', '0']], more: false, wakeUnread: '0' }
          : { code: 'NOT_AVAILABLE', retryable: false },
      ),
    experience: () => Promise.resolve({ code: 'NOT_AVAILABLE', retryable: false }),
    intervalMs: () => Promise.resolve(1000),
    contract: (principalId, contractId) =>
      Promise.resolve(
        principalId === 'pA' && contractId === 'c/known'
          ? ({ code: 'OK', retryable: false, tick: '3', contract: { contractId: 'c/known', status: 'offered', terms: [{ kind: 'grant', from: 'n/0/0', to: 'm/9', ops: ['cancel', 'command'], after: '0', until: '10' }] }, escrow: {} } as never)
          : { code: 'NOT_AVAILABLE', retryable: false },
      ),
    contracts: (principalId) => Promise.resolve(principalId === 'pA' ? ({ code: 'OK', retryable: false, tick: '3', contracts: [] } as never) : { code: 'NOT_AVAILABLE', retryable: false }),
    org: (principalId, orgId) =>
      Promise.resolve(
        principalId === 'pA' && orgId === 'g/known'
          ? ({ code: 'OK', retryable: false, tick: '3', org: { orgId: 'g/known', nameB64: Buffer.from('Hill Café').toString('base64'), status: 'active' }, treasury: { coin: '5' }, proposals: [{ proposalId: 'q/1', org: 'g/known', action: { kind: 'offer' }, status: 'executed' }, { proposalId: 'q/2', org: 'g/known', action: { kind: 'pay' }, status: 'open' }] } as never)
          : { code: 'NOT_AVAILABLE', retryable: false },
      ),
    orgs: (principalId) =>
      Promise.resolve(principalId === 'pA' ? ({ code: 'OK', retryable: false, tick: '3', orgs: [], invitations: [{ org: 'g/inv', nameB64: Buffer.from('Inn').toString('base64'), charter: { decision: 'head', votingTicks: '10' }, members: ['m/9'] }] } as never) : { code: 'NOT_AVAILABLE', retryable: false }),
    proposal: (principalId, proposalId) =>
      Promise.resolve(
        principalId === 'pA' && (proposalId === 'q/done' || proposalId === 'q/open')
          ? ({ code: 'OK', retryable: false, tick: '3', proposal: { proposalId, org: 'g/known', action: { kind: 'pay' }, status: proposalId === 'q/done' ? 'passed' : 'open', votes: { 'n/0/0': 'yes' } } } as never)
          : { code: 'NOT_AVAILABLE', retryable: false },
      ),
    research: (request) => {
      const actorId = request.actorId ?? 'n/0/0';
      if (request.principalId !== 'pA' || (actorId !== 'n/0/0' && actorId !== 'm/0')) return Promise.resolve({ code: 'NOT_AVAILABLE', retryable: false });
      const decided = (id: string, decideTick: string) => ({ inventionId: id, actor: actorId, nameB64: b64(id === I_MILL ? 'Mühle' : 'Old'), place: 'centre', decideTick, status: 'accepted', reasons: [], def: D_MILL });
      if (request.before === I_MILL) return Promise.resolve({ code: 'OK', retryable: false, tick: '3', actorId, decided: [decided(I_OLD, '1')], older: null } as never);
      if (request.before !== undefined) return Promise.resolve({ code: 'NOT_AVAILABLE', retryable: false });
      const def = (id: string) => DEFS[id] as { nameB64: string; place: string; inputs: object; outputs: object; steps: object[] };
      return Promise.resolve({
        code: 'OK',
        retryable: false,
        tick: '3',
        actorId,
        findings: actorId === 'm/0' ? [] : [{ actorId, findingId: '0'.repeat(24), method: 'grind', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, x: '2', y: '5', tick: '2' }],
        reviewing: [{ inventionId: `i/${'b'.repeat(24)}`, actor: actorId, nameB64: b64('Next'), place: 'centre', decideTick: '30', status: 'reviewing', reasons: [], def: null }],
        knows: [
          { actorId, defId: D_MILL, tick: '9', via: 'invented', contract: null, definition: def(D_MILL) },
          { actorId, defId: D_KNOWN, tick: '1', via: 'taught', contract: 'c/x', definition: def(D_KNOWN) },
        ],
        decided: request.max === 1 ? [decided(I_MILL, '9')] : [decided(I_MILL, '9'), decided(I_OLD, '1')],
        older: request.max === 1 ? I_MILL : null,
      } as never);
    },
    invention: (principalId, inventionId) =>
      Promise.resolve(
        principalId === 'pA' && inventionId === I_MILL
          ? ({ code: 'OK', retryable: false, tick: '3', invention: { inventionId, actor: 'n/0/0', nameB64: b64('Mühle'), status: 'accepted', reasons: [], def: D_MILL } } as never)
          : { code: 'NOT_AVAILABLE', retryable: false },
      ),
    definition: (principalId, defId) =>
      Promise.resolve(principalId === 'pA' && DEFS[defId] !== undefined ? ({ code: 'OK', retryable: false, tick: '3', definition: DEFS[defId] } as never) : { code: 'NOT_AVAILABLE', retryable: false }),
    observe: (principalId, actorId) =>
      Promise.resolve(
        principalId === 'pA' && actorId === 'm/9'
          ? ({ code: 'OK', retryable: false, tick: '3', view: { actorId: 'm/9', cells: [{ x: '2', y: '5', terrain: 'plains', passable: true }], map: { width: '48' } } } as never)
          : { code: 'NOT_AVAILABLE', retryable: false },
      ),
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(limits = { readsPerMinute: 3, writesPerMinute: 2 }, sight?: Sight): { gw: MuseGateway; store: GatewayStore; sent: Sent[]; clock: { t: number } } {
  const dir = mkdtempSync(join(tmpdir(), 'mw-gw-'));
  const store = GatewayStore.open(dir, 'w-1');
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const sent: Sent[] = [];
  const clock = { t: 600_000 };
  const gw = new MuseGateway({ link: fakeLink(sent), store, clock: { nowMs: () => clock.t }, limits, ...(sight === undefined ? {} : { sight }) });
  return { gw, store, sent, clock };
}

async function tokenFor(gw: MuseGateway, store: GatewayStore, principalId?: string): Promise<string> {
  const { code } = store.invite({ nowMs: 0, ...(principalId === undefined ? {} : { principalId }) });
  const r = await gw.call('register', null, { code });
  expect(r.code).toBe('OK');
  return r['token'] as string;
}

describe('authentication', () => {
  it('register: a code once; an unknown and a used code get the same NOT_AVAILABLE', async () => {
    const { gw, store } = setup();
    const { code } = store.invite({ nowMs: 0 });
    const first = await gw.call('register', null, { code });
    expect(first).toMatchObject({ code: 'OK', retryable: false, token: expect.stringMatching(/^mwt_/) });
    expect(await gw.call('register', null, { code })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await gw.call('register', null, { code: 'mwc_nope' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await gw.call('register', null, {})).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
  });

  it('every other tool needs a valid token; a Muse without a principal or body is NOT_INCARNATE', async () => {
    const { gw, store } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const unbound = await tokenFor(gw, store);
    const bound = await tokenFor(gw, store, 'pA');
    const ghost = await tokenFor(gw, store, 'pB'); // a principal with no body in the (fake) world
    for (const spec of TOOL_SPECS.filter((t) => t.name !== 'register')) {
      expect(await gw.call(spec.name, null, {}), spec.name).toEqual({ code: 'UNAUTHORIZED', retryable: false });
      expect(await gw.call(spec.name, 'mwt_forged', {}), spec.name).toEqual({ code: 'UNAUTHORIZED', retryable: false });
      if (spec.name !== 'rules') expect(await gw.call(spec.name, unbound, {}), spec.name).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    }
    expect(await gw.call('get_self', ghost, {})).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    expect(await gw.call('get_self', bound, {})).toMatchObject({ code: 'OK', self: { actorId: 'n/0/0' } });
    expect(await gw.call('observe', bound, {})).toMatchObject({ code: 'OK', tick: '3' });
  });
});

describe('rate limits', () => {
  it('per token and per kind: BUSY with retryAfterMs at the limit, other tokens unaffected, a new minute starts afresh', async () => {
    const { gw, store, clock } = setup({ readsPerMinute: 3, writesPerMinute: 2 });
    const a = await tokenFor(gw, store, 'pA');
    const b = await tokenFor(gw, store, 'pA2');
    clock.t = 600_000 + 15_000;
    for (let i = 0; i < 3; i++) expect((await gw.call('get_self', a, {})).code).toBe('OK');
    expect(await gw.call('observe', a, {})).toEqual({ code: 'BUSY', retryable: true, reason: 'RATE_LIMITED', retryAfterMs: '45000' });
    expect((await gw.call('rules', a, {})).code).toBe('BUSY');
    // writes have their own budget
    expect((await gw.call('act', a, { command: '{}' })).code).toBe('BUSY'); // the world's BUSY (fake), not the limit
    expect((await gw.call('act', a, { command: '{}' })).code).toBe('BUSY');
    expect(await gw.call('act', a, { command: '{}' })).toMatchObject({ reason: 'RATE_LIMITED' });
    // another token
    expect((await gw.call('rules', b, {})).code).toBe('OK');
    clock.t = 660_000;
    expect((await gw.call('get_self', a, {})).code).toBe('OK');
  });
});

describe('observe', () => {
  it('adds the other bodies in sight; the whole map only when asked for', async () => {
    const asked: string[] = [];
    const sight: Sight = {
      bodiesNear: (observer, tick, radius) => {
        asked.push(`${observer}@${tick}/${radius.toString()}`);
        return [{ actorId: 'm/1', x: '1', y: '2' }];
      },
      close: () => undefined,
    };
    const { gw, store } = setup({ readsPerMinute: 100, writesPerMinute: 100 }, sight);
    const t = await tokenFor(gw, store, 'pA');
    const small = await gw.call('observe', t, {});
    expect(small).toEqual({
      code: 'OK',
      retryable: false,
      tick: '3',
      view: { actorId: 'n/0/0', cells: { x: '2', y: '5', width: '2', height: '2', terrain: ['pw', 'fm'], passable: ['10', '10'] }, bodies: [{ actorId: 'm/1', x: '1', y: '2' }] },
    });
    expect(await gw.call('observe', t, { map: false })).toEqual(small);
    expect((await gw.call('observe', t, { map: true }))['view']).toMatchObject({ map: { width: '48' }, bodies: [{ actorId: 'm/1' }] });
    expect(asked[0]).toBe(`n/0/0@3/${PARAMS.laws.sightRadius}`);
    expect(await gw.call('observe', t, { map: 'yes' })).toMatchObject({ code: 'INVALID_DECLARATION' });
  });

  it('asks again while a tick commits in between; UNAVAILABLE if the ticks never meet', async () => {
    let n = 0;
    const flaky: Sight = { bodiesNear: () => (++n < 3 ? null : []), close: () => undefined };
    const a = setup({ readsPerMinute: 100, writesPerMinute: 100 }, flaky);
    expect((await a.gw.call('observe', await tokenFor(a.gw, a.store, 'pA'), {}))['code']).toBe('OK');
    expect(n).toBe(3);
    const never: Sight = { bodiesNear: () => null, close: () => undefined };
    const b = setup({ readsPerMinute: 100, writesPerMinute: 100 }, never);
    expect(await b.gw.call('observe', await tokenFor(b.gw, b.store, 'pA'), {})).toEqual({ code: 'UNAVAILABLE', retryable: true });
  });
});

describe('cursors', () => {
  it('a cursor works only for its own world and principal; anything else is the same NOT_AVAILABLE', async () => {
    const { gw, store } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const a = await tokenFor(gw, store, 'pA');
    const first = await gw.call('poll', a, {});
    expect(first).toMatchObject({ code: 'OK', items: [], more: false, pollAfterMs: '1000', cursor: expect.stringMatching(/^mwc1./) });
    expect((await gw.call('poll', a, { cursor: first['cursor'] }))['code']).toBe('OK');
    const NA = { code: 'NOT_AVAILABLE', retryable: false };
    const otherWorld = gw.cursors.seal({ worldId: 'w-2', principalId: 'pA', positions: [['n/0/0', 0n]] });
    const otherPrincipal = gw.cursors.seal({ worldId: 'w-1', principalId: 'pB', positions: [['n/1/0', 0n]] });
    for (const cursor of [otherWorld, otherPrincipal, 'mwc1.AAAA', 7]) expect(await gw.call('poll', a, { cursor })).toEqual(NA);
    expect(await gw.call('poll', a, { max: '0' })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('poll', a, { max: 201 })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('get_experience', a, { from: '1', to: '500' })).toMatchObject({ code: 'INVALID_DECLARATION' });
  });
});

describe('bodies and answers', () => {
  it('act sends the text as it is, an object in canonical form, and refuses a body of the other kind', async () => {
    const { gw, store, sent } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    const text = '{"schema":"command-v1", "key":"k1","actor":"n/0/0","expiresTick":"9","plan":[]}';
    expect(await gw.call('act', t, { command: text })).toEqual({ code: 'BUSY', retryable: true, retryAfterTick: '7' });
    await gw.call('act', t, { command: { schema: 'command-v1', key: 'k2', actor: 'n/0/0', expiresTick: '9', plan: [] } });
    expect(sent).toEqual([
      { principalId: 'pA', raw: text },
      { principalId: 'pA', raw: '{"actor":"n/0/0","expiresTick":"9","key":"k2","plan":[],"schema":"command-v1"}' },
    ]);
    expect(await gw.call('act', t, { command: { schema: 'cancel-v2', key: 'c', targetKey: 'k1' } })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('cancel', t, { cancel: text })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('act', t, { command: { n: 1 } })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('act', t, { command: 5 })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(sent).toHaveLength(2);
  });

  it('contracts: envelopes for the own body in canonical form; an offer names its contract id; one NOT_AVAILABLE for anything not one\'s own', async () => {
    const { gw, store, sent } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    const terms = [{ kind: 'deposit', party: 'n/0/0', resource: 'coin', qty: '5' }];
    const offered = await gw.call('offer_contract', t, { key: 'o1', parties: ['n/0/0', 'm/9'], acceptBy: 40, terms });
    expect(offered).toEqual({ code: 'ACCEPTED', retryable: false, receipt: { kind: 'contract', status: 'applied' }, contract: contractIdOf('pA', 'o1') });
    expect(sent.at(-1)).toEqual({ principalId: 'pA', raw: canonicalize({ acceptBy: '40', actor: 'n/0/0', key: 'o1', parties: ['n/0/0', 'm/9'], schema: 'contract-v1', terms }) });
    // the other envelopes: the own body as actor, a JSON integer term written as a decimal string
    await gw.call('accept_contract', t, { key: 'a1', contract: 'c/x' });
    await gw.call('fulfil', t, { key: 'f1', contract: 'c/x', term: 2 });
    await gw.call('revoke_grant', t, { key: 'r1', contract: 'c/x', term: '1' });
    await gw.call('withdraw_contract', t, { key: 'w1', contract: 'c/x' });
    expect(sent.slice(-4).map((x) => x.raw)).toEqual([
      '{"actor":"n/0/0","contract":"c/x","key":"a1","schema":"accept-v1"}',
      '{"actor":"n/0/0","contract":"c/x","key":"f1","schema":"fulfil-v1","term":"2"}',
      '{"actor":"n/0/0","contract":"c/x","key":"r1","schema":"revoke-v1","term":"1"}',
      '{"actor":"n/0/0","contract":"c/x","key":"w1","schema":"withdraw-v1"}',
    ]);
    const before = sent.length;
    expect(await gw.call('accept_contract', t, { key: 'not an id!', contract: 'c/x' })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('fulfil', t, { key: 'f2', contract: 'c/x' })).toMatchObject({ code: 'INVALID_DECLARATION', detail: 'term is required' });
    expect(await gw.call('offer_contract', t, { key: 'o2', parties: ['n/0/0'], acceptBy: '1.5', terms: [{ qty: 1.5 }] })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(sent).toHaveLength(before);
    // reads: one's own contract; any other id is the same NOT_AVAILABLE
    expect(await gw.call('get_contract', t, { contract: 'c/known' })).toEqual({ code: 'OK', retryable: false, tick: '3', contract: { contractId: 'c/known', status: 'offered', terms: [{ kind: 'grant', from: 'n/0/0', to: 'm/9', ops: ['cancel', 'command'], after: '0', until: '10' }] }, escrow: {} });
    expect(await gw.call('get_contract', t, { contract: 'c/other' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await gw.call('get_contract', t, { contract: 7 })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('list_contracts', t, {})).toEqual({ code: 'OK', retryable: false, tick: '3', contracts: [] });
    // observe through a delegated body; any other actor is NOT_AVAILABLE (not NOT_INCARNATE)
    expect(await gw.call('observe', t, { actor: 'm/9' })).toMatchObject({ code: 'OK', view: { actorId: 'm/9', bodies: [] } });
    expect(await gw.call('observe', t, { actor: 'm/8' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
  });

  it('the grant guard: an offer or an acceptance that hands over one\'s own body needs allowGrant: true; nothing is sent without it', async () => {
    const { gw, store, sent } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    const mine = { kind: 'grant', from: 'n/0/0', to: 'm/9', ops: ['cancel', 'command'], after: '0', until: '10' };
    const offer = { key: 'lend', parties: ['n/0/0', 'm/9'], acceptBy: '40', terms: [{ kind: 'deposit', party: 'm/9', resource: 'coin', qty: '5' }, mine] };
    const refused = await gw.call('offer_contract', t, offer);
    expect(refused).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false, reason: 'HANDS_OVER_BODY', grants: [{ term: '1', to: 'm/9', ops: ['cancel', 'command'], after: '0', until: '10' }] });
    expect(refused['detail']).toContain('hands over your body n/0/0');
    expect(refused['detail']).toContain('give away, sell or buy');
    expect(refused['detail']).toContain('"allowGrant": true');
    expect(sent).toHaveLength(0);
    expect(await gw.call('offer_contract', t, { ...offer, allowGrant: 'yes' })).toMatchObject({ code: 'INVALID_DECLARATION', detail: 'allowGrant is true or false' });
    // with the flag it goes, and the flag is not part of the envelope (the same key stays the same envelope)
    expect(await gw.call('offer_contract', t, { ...offer, allowGrant: true })).toMatchObject({ code: 'ACCEPTED' });
    expect(sent.at(-1)?.raw).not.toContain('allowGrant');
    // a grant of someone else's body to me needs no flag
    expect(await gw.call('offer_contract', t, { ...offer, key: 'borrow', terms: [{ ...mine, from: 'm/9', to: 'n/0/0' }] })).toMatchObject({ code: 'ACCEPTED' });
    // accepting a contract that grants my body: refused, then accepted with the flag; an unknown contract goes to the world as ever
    const n = sent.length;
    expect(await gw.call('accept_contract', t, { key: 'a1', contract: 'c/known' })).toMatchObject({ code: 'INVALID_DECLARATION', reason: 'HANDS_OVER_BODY', grants: [{ term: '0', to: 'm/9' }] });
    expect(sent).toHaveLength(n);
    await gw.call('accept_contract', t, { key: 'a1', contract: 'c/known', allowGrant: true });
    await gw.call('accept_contract', t, { key: 'a2', contract: 'c/unknown' });
    expect(sent.slice(n).map((x) => x.raw)).toEqual(['{"actor":"n/0/0","contract":"c/known","key":"a1","schema":"accept-v1"}', '{"actor":"n/0/0","contract":"c/unknown","key":"a2","schema":"accept-v1"}']);
  });

  it('organisations: envelopes for the own body; the ids in the answers; names decoded; one NOT_AVAILABLE for anything not one\'s own', async () => {
    const { gw, store, sent } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    await gw.call('found_org', t, { key: 'f1', name: 'Hill Café', charter: { decision: 'majority', votingTicks: 144 } });
    await gw.call('propose', t, { key: 'p1', org: 'g/x', action: { kind: 'admit', actor: 'm/9' } });
    await gw.call('vote', t, { key: 'v1', proposal: 'q/x', vote: 'no' });
    await gw.call('join_org', t, { key: 'j1', org: 'g/x' });
    await gw.call('leave_org', t, { key: 'l1', org: 'g/x' });
    await gw.call('decline_org', t, { key: 'd1', org: 'g/x' });
    expect(sent.map((x) => x.raw)).toEqual([
      `{"actor":"n/0/0","charter":{"decision":"majority","votingTicks":"144"},"key":"f1","nameB64":"${Buffer.from('Hill Café').toString('base64')}","schema":"org-found-v1"}`,
      '{"action":{"actor":"m/9","kind":"admit"},"actor":"n/0/0","key":"p1","org":"g/x","schema":"org-propose-v1"}',
      '{"actor":"n/0/0","key":"v1","proposal":"q/x","schema":"org-vote-v1","vote":"no"}',
      '{"actor":"n/0/0","key":"j1","org":"g/x","schema":"org-join-v1"}',
      '{"actor":"n/0/0","key":"l1","org":"g/x","schema":"org-leave-v1"}',
      '{"actor":"n/0/0","key":"d1","org":"g/x","schema":"org-decline-v1"}',
    ]);
    expect(await gw.call('found_org', t, { key: 'f2', name: 5, charter: {} })).toMatchObject({ code: 'INVALID_DECLARATION' });
    // an org offer that grants my own body is guarded like any other
    const grant = { kind: 'grant', from: 'n/0/0', to: 'm/9', ops: ['work'], after: '0', until: '9' };
    expect(await gw.call('propose', t, { key: 'p2', org: 'g/x', action: { kind: 'offer', contract: { parties: ['g/x', 'n/0/0', 'm/9'], acceptBy: '9', terms: [grant] } } })).toMatchObject({ reason: 'HANDS_OVER_BODY' });
    expect(sent).toHaveLength(6);
    // reads: the name decoded, a carried-out offer names its contract; anything else is the same NOT_AVAILABLE
    const org = await gw.call('get_org', t, { org: 'g/known' });
    expect(org).toMatchObject({ code: 'OK', org: { name: 'Hill Café' }, treasury: { coin: '5' } });
    expect(org['proposals']).toEqual([
      { proposalId: 'q/1', org: 'g/known', action: { kind: 'offer' }, status: 'executed', contract: contractIdOf('g/known', 'q/1') },
      { proposalId: 'q/2', org: 'g/known', action: { kind: 'pay' }, status: 'open' },
    ]);
    expect(await gw.call('get_org', t, { org: 'g/other' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await gw.call('get_proposal', t, { proposal: 'q/9' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    // a refused vote: a member is told why; anyone else gets the one NOT_AVAILABLE
    expect(await gw.call('vote', t, { key: 'v2', proposal: 'q/done', vote: 'yes' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false, detail: 'the proposal is already passed', status: 'passed' });
    expect(await gw.call('vote', t, { key: 'v3', proposal: 'q/open', vote: 'no' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false, detail: 'your body has already voted on this proposal', status: 'open' });
    expect(await gw.call('vote', t, { key: 'v4', proposal: 'q/9', vote: 'yes' })).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(await gw.call('list_orgs', t, {})).toMatchObject({ code: 'OK', invitations: [{ org: 'g/inv', name: 'Inn' }] });
  });

  it('research: invent and forget are envelopes for the own body; the proposal id in the answer; reads decode names and show a used definition only when it is known', async () => {
    const { gw, store, sent } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    const step = { kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } };
    expect(await gw.call('invent', t, { key: 'mill-1', name: 'Mühle', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [step] })).toMatchObject({ code: 'BUSY' }); // the fake world's answer
    await gw.call('forget', t, { key: 'f1', def: D_KNOWN });
    await gw.call('forget', t, { key: 'f2', finding: '0'.repeat(24) });
    await gw.call('forget', t, { key: 'f3' }); // neither: the world refuses it
    expect(sent.map((x) => x.raw)).toEqual([
      `{"actor":"n/0/0","inputs":{"grain":"9"},"key":"mill-1","nameB64":"${b64('Mühle')}","outputs":{"ore":"2"},"place":"centre","schema":"invent-v1","steps":[{"inputs":{"grain":"9"},"kind":"method","method":"grind","outputs":{"ore":"2"}}]}`,
      `{"actor":"n/0/0","def":"${D_KNOWN}","finding":null,"key":"f1","schema":"forget-v1"}`,
      `{"actor":"n/0/0","def":null,"finding":"${'0'.repeat(24)}","key":"f2","schema":"forget-v1"}`,
      '{"actor":"n/0/0","def":null,"finding":null,"key":"f3","schema":"forget-v1"}',
    ]);
    expect(await gw.call('invent', t, { key: 'mill-2', name: 7, place: 'centre', inputs: {}, outputs: {}, steps: [] })).toMatchObject({ code: 'INVALID_DECLARATION', detail: 'name must be text' });
    expect(await gw.call('invent', t, { key: 'mill-3', name: 'x', place: 'centre', inputs: { grain: 9 }, outputs: {}, steps: [] })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('invent', t, { key: 'mill-4', name: 'x', place: 'centre', inputs: {}, outputs: {} })).toMatchObject({ code: 'INVALID_DECLARATION', detail: 'steps is required' });
    expect(sent).toHaveLength(4);
    // research, in one read of the world: the own body's rows, names decoded, each known definition with its name, place and bags
    const r = await gw.call('get_research', t, {});
    expect(r).toMatchObject({
      code: 'OK',
      tick: '3',
      actorId: 'n/0/0',
      findings: [{ findingId: '0'.repeat(24) }],
      reviewing: [{ name: 'Next', status: 'reviewing' }],
      decided: [{ name: 'Mühle', status: 'accepted', def: D_MILL }, { name: 'Old' }],
      older: null,
    });
    expect(r['knows']).toEqual([
      { actorId: 'n/0/0', defId: D_MILL, tick: '9', via: 'invented', contract: null, name: 'Mühle', place: 'centre', inputs: { grain: '18' }, outputs: { ore: '4' } },
      { actorId: 'n/0/0', defId: D_KNOWN, tick: '1', via: 'taught', contract: 'c/x', name: 'Grinder', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' } },
    ]);
    // pages of decided proposals: older names where the next page goes on; a later page has only decided ones
    expect(await gw.call('get_research', t, { max: 1 })).toMatchObject({ decided: [{ inventionId: I_MILL }], older: I_MILL });
    expect(await gw.call('get_research', t, { before: I_MILL })).toEqual({ code: 'OK', retryable: false, tick: '3', actorId: 'n/0/0', decided: [expect.objectContaining({ inventionId: I_OLD, name: 'Old' })], older: null });
    for (const max of [0, '0', 201, '1.5', -1]) expect(await gw.call('get_research', t, { max }), String(max)).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('get_research', t, { before: 5 })).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(await gw.call('get_research', t, { actor: 'm/0' })).toMatchObject({ code: 'OK', actorId: 'm/0', findings: [] }); // an earlier body
    const NA = { code: 'NOT_AVAILABLE', retryable: false };
    expect(await gw.call('get_research', t, { actor: 'm/9' })).toEqual(NA); // another's (or a delegated) body
    expect(await gw.call('get_research', t, { before: `i/${'f'.repeat(24)}` })).toEqual(NA); // not a decided proposal of the body
    expect(await gw.call('get_research', t, { actor: 5 })).toMatchObject({ code: 'INVALID_DECLARATION' });
    // one proposal by its id
    expect(await gw.call('get_invention', t, { invention: I_MILL })).toEqual({ code: 'OK', retryable: false, tick: '3', invention: expect.objectContaining({ inventionId: I_MILL, name: 'Mühle', def: D_MILL }) });
    expect(await gw.call('get_invention', t, { invention: I_OLD })).toEqual(NA);
    expect(await gw.call('get_invention', t, {})).toMatchObject({ code: 'INVALID_DECLARATION' });
    // a definition: its name; each used one with its name and bags when known, by id only when not
    const mill = await gw.call('get_definition', t, { def: D_MILL });
    expect(mill).toEqual({
      code: 'OK',
      retryable: false,
      tick: '3',
      definition: {
        ...DEFS[D_MILL],
        name: 'Mühle',
        steps: [
          { kind: 'use', def: D_KNOWN, times: '2', known: true, name: 'Grinder', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' } },
          { kind: 'use', def: D_UNKNOWN, times: '1', known: false },
        ],
      },
    });
    expect(await gw.call('get_definition', t, { def: D_KNOWN })).toMatchObject({ code: 'OK', definition: { name: 'Grinder', steps: [{ kind: 'method', method: 'grind' }] } });
    expect(await gw.call('get_definition', t, { def: D_UNKNOWN })).toEqual(NA);
    expect(await gw.call('get_definition', t, { def: 'd/nonsense' })).toEqual(NA);
    expect(await gw.call('get_definition', t, {})).toMatchObject({ code: 'INVALID_DECLARATION' });
    // a principal without a body: NOT_INCARNATE, as for every other tool
    const ghost = await tokenFor(gw, store, 'pB');
    expect(await gw.call('get_research', ghost, {})).toEqual({ code: 'NOT_INCARNATE', retryable: true });
    expect(MAX_KNOWN).toBe(64n); // (the tool descriptions name the limits)
    expect(TOOL_SPECS.find((x) => x.name === 'forget')?.description).toContain('at most 64 definitions');
  });

  it('get_research is one read of the world: no read of the body first, no read per known definition', async () => {
    const calls: string[] = [];
    const base = fakeLink([]);
    const link: WorldLink = {
      ...base,
      self: (p) => (calls.push('self'), base.self(p)),
      definition: (p, d) => (calls.push('definition'), base.definition(p, d)),
      research: (request) => (calls.push(`research ${JSON.stringify(request)}`), base.research(request)),
    };
    const dir = mkdtempSync(join(tmpdir(), 'mw-gw-'));
    const store = GatewayStore.open(dir, 'w-1');
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    const gw = new MuseGateway({ link, store, limits: { readsPerMinute: 100, writesPerMinute: 100 } });
    const t = await tokenFor(gw, store, 'pA');
    expect((await gw.call('get_research', t, {}))['code']).toBe('OK');
    expect((await gw.call('get_research', t, { actor: 'm/0', max: '5', before: I_MILL }))['code']).toBe('OK');
    expect(calls).toEqual(['research {"principalId":"pA","max":20}', 'research {"principalId":"pA","max":5,"actorId":"m/0","before":"' + I_MILL + '"}']);
  });

  it('research: the answer to invent names the proposal (its id fixed by the principal and the key)', async () => {
    const sent: Sent[] = [];
    const link = { ...fakeLink(sent), submit: () => Promise.resolve({ code: 'ACCEPTED', retryable: false, receipt: { kind: 'invent', status: 'applied' } } as never) };
    const dir = mkdtempSync(join(tmpdir(), 'mw-gw-'));
    const store = GatewayStore.open(dir, 'w-1');
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    const gw = new MuseGateway({ link, store, limits: { readsPerMinute: 100, writesPerMinute: 100 } });
    const t = await tokenFor(gw, store, 'pA');
    const r = await gw.call('invent', t, { key: 'mill-1', name: 'Mill', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [] });
    expect(r).toEqual({ code: 'ACCEPTED', retryable: false, receipt: { kind: 'invent', status: 'applied' }, invention: inventionIdOf('pA', 'mill-1') });
    // a teach term needs no allowGrant: it hands over knowledge, not the body
    const teach = { kind: 'teach', from: 'n/0/0', to: 'm/9', def: D_MILL, after: '0', spec: null };
    expect(await gw.call('offer_contract', t, { key: 'sell-mill', parties: ['n/0/0', 'm/9'], acceptBy: '40', terms: [teach] })).toMatchObject({ code: 'ACCEPTED', contract: contractIdOf('pA', 'sell-mill') });
  });

  it('rules: every topic is text from the Parameters; an unknown topic is refused', async () => {
    const { gw, store } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    for (const topic of RULE_TOPICS) {
      const r = await gw.call('rules', t, { topic });
      expect(r).toMatchObject({ code: 'OK', topic });
      expect(typeof r['text']).toBe('string');
    }
    expect(String((await gw.call('rules', t, { topic: 'market' }))['text'])).toContain(`${PARAMS.market.bidPerMille} / 1000`);
    const text = async (topic: string): Promise<string> => String((await gw.call('rules', t, { topic }))['text']);
    expect(await text('sites')).toContain(`up to ${PARAMS.laws.fieldCap}`);
    const start = BigInt(PARAMS.laws.fieldCap) / 2n;
    expect(await text('sites')).toContain(`a field holds ${String(start)} grain (${String((start + BigInt(PARAMS.laws.yieldField) - 1n) / BigInt(PARAMS.laws.yieldField))} WORKs' worth without a tool`);
    expect(await text('sites')).toContain(`about ${PARAMS.population.workPerMille} grain a day per 1000 people`);
    expect(await text('sites')).toContain(`${PARAMS.laws.timberGrowth} wood every day`);
    expect(await text('market')).toContain('bidDepth = min(');
    expect(await text('commands')).toContain('the whole plan is tried first');
    expect(await text('commands')).toContain('pc in a receipt');
    expect(await text('pace')).toContain(`falls by ${PARAMS.laws.fatigueRecovery}`);
    expect(await text('experience')).toContain('wakeUnread');
    expect(await text('pace')).toContain(`At ${PARAMS.laws.fatigueMax} or more, WORK and CRAFT fail EXHAUSTED`);
    expect(await text('pace')).toContain('fails PACE');
    expect(await text('experience')).toContain('NO_BODY, NO_AUTHORITY, FAILING');
    expect(await text('experience')).toContain('at most notify');
    const c = PARAMS.contract;
    expect(await text('contracts')).toContain(`A contract binds 2 to ${c.maxParties} bodies`);
    expect(await text('contracts')).toContain(`with 1 to ${c.maxTerms} terms and an acceptBy tick at most ${c.maxTicks} ticks ahead`);
    expect(await text('contracts')).toContain(`At most ${c.maxLivePerPrincipal} live contracts per Muse`);
    expect(await text('contracts')).toContain('breached');
    expect(await text('contracts')).toContain('"allowGrant": true');
    expect(await text('contracts')).toContain('onBreach');
    expect(await text('orgs')).toContain(`at most ${String(ORG_MAX_MEMBERS)}; the bodies of one Muse may be members of at most ${String(ORG_MAX_PER_PRINCIPAL)}`);
    expect(await text('orgs')).toContain(`votingTicks 1 to ${PARAMS.contract.maxTicks}`);
    expect(await text('orgs')).toContain('VOTED_DOWN');
    expect(await text('contracts')).toContain('(ops "work")');
    expect(await text('experience')).toContain('An order item names the body it moved (actor)');
    expect(await text('commands')).toContain('granted you command');
    // research: the public rules and constants, this world's review times; never its laws or what they are drawn from
    const research = await text('research');
    for (const words of ['grain 1, ore 3, tools 7, wood 2', 'grind, heat, press, soak', 'centre (a settlement centre), field, mine and woodlot', 'none —', 'faint —', 'partial —', 'complete —', 'NO_EVIDENCE', 'UNKNOWN_DEF', 'PLACE (step)', 'FLOW_SHORT', 'FLOW_END', 'TOO_COMPLEX', 'DUPLICATE', 'LIMIT', 'NO_REACTION', 'forget', 'teach', 'after "0"']) {
      expect(research, words).toContain(words);
    }
    expect(research).toContain(`${PARAMS.research.reviewTicks} + ${PARAMS.research.reviewPerStep} x (its method steps)`);
    // the range of both qualities is public (phase3-rules-m3 §16), and what a non-empty short does not tell
    expect(research).toContain('a whole number from 0 to 9 that never changes; a reaction there may need some least quality, also from 0 to 9');
    expect(research).toContain('a place of quality 9 meets every need');
    expect(research).toContain('a non-empty short does not tell whether it does');
    for (const hidden of ['lawPerMille', 'lawLossPerMille', 'maxLawQty', 'minGrade']) expect(research, hidden).not.toContain(hidden);
    expect(await text('contracts')).toContain('teach {"kind":"teach","from","to","def","after","spec"}');
    expect(await text('pace')).toContain('MOVE, WORK, CRAFT, ASSAY, EXPERIMENT and APPLY are body ops');
    expect(await gw.call('rules', t, { topic: 'gossip' })).toMatchObject({ code: 'INVALID_DECLARATION' });
  });

  it('rules body: the daily tax in words from the Parameters (a share of the coin held; a head part only when there is one)', () => {
    const w = BigInt(PARAMS.tax.wealthPerMille);
    const free = (1000n + w - 1n) / w; // the least coin that pays 1 (50 at 20 per mille)
    const body = rulesText(PARAMS, 'body');
    expect(PARAMS.tax.head).toBe('0');
    expect(body).toContain(`a share of the coin, ${PARAMS.tax.wealthPerMille} per mille of it`);
    expect(body).toContain(`100 coin give ${String((100n * w) / 1000n)}, less than ${String(free)} coin give 0`);
    expect(body).toContain(`There is no tax per head, so with less than ${String(free)} coin you pay nothing.`);
    expect(body).not.toMatch(/\b0 coin plus/);
    const withHead = rulesText({ ...PARAMS, tax: { head: '1', wealthPerMille: '20' } }, 'body');
    expect(withHead).toContain('1 coin plus 20 per mille of it');
    expect(withHead).not.toContain('no tax per head');
    expect(rulesText({ ...PARAMS, tax: { head: '2', wealthPerMille: '0' } }, 'body')).toContain("home settlement's market: 2 coin (as much as you can pay).");
    expect(rulesText({ ...PARAMS, tax: { head: '0', wealthPerMille: '0' } }, 'body')).toContain('There is no tax.');
    // the NPCs' trade, in words (no numbers of an older world)
    expect(rulesText(PARAMS, 'market')).toContain('make tools to sell when a market they know pays more for a tool than its wood and ore cost');
  });

  it('rules overview: the real-time pace when the gateway runs the world itself, "not known" when attached', async () => {
    const { gw, store } = setup({ readsPerMinute: 100, writesPerMinute: 100 });
    const t = await tokenFor(gw, store, 'pA');
    // the fake world ticks every 1000 ms: a day of 144 ticks is 2.4 minutes, a year 14.4 hours
    const writer = String((await gw.call('rules', t, {}))['text']);
    expect(writer).toContain('one tick about every 1000 ms; a day is about 2.4 minutes, a season about 3.6 hours, a year about 14 hours.');
    expect(String((await gw.call('rules', t, { topic: 'body' }))['text'])).not.toContain('Real time');

    const attached = new MuseGateway({ link: { ...fakeLink([]), mode: 'attached' }, store, clock: { nowMs: () => 600_000 }, limits: { readsPerMinute: 100, writesPerMinute: 100 } });
    const text = String((await attached.call('rules', t, { topic: 'overview' }))['text']);
    expect(text).toContain('how long a tick takes here is not known to this gateway');
    expect(text).not.toContain(' ms;');
  });

  it('a tool result carries the canonical JSON text and the same object; failures are flagged isError', () => {
    const ok = toCallToolResult({ code: 'OK', retryable: false, b: '2', a: '1' });
    expect(ok).toEqual({ content: [{ type: 'text', text: '{"a":"1","b":"2","code":"OK","retryable":false}' }], structuredContent: { code: 'OK', retryable: false, b: '2', a: '1' } });
    expect(toCallToolResult({ code: 'BUSY', retryable: true }).isError).toBe(true);
  });
});
