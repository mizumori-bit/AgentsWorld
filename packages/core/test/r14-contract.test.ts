// Contracts and delegation (phase3-rules-m1): the ids (§3.1), admission of the five envelopes (§4), the
// contract phase (§5) — exchange, unfunded activation, expiry, withdrawal, delivery and breach, delegation,
// mutual cancellation — and the experience items (§7). Every world here is T_PARAMS (inert markets, no
// population, no tax) with three external bodies of three principals.
import { describe, expect, it } from 'vitest';
import { contractIdOf, escrowIdOf, publicReceiptOf } from '../src/index.ts';
import type { CommitBundle, ContractRow, ExpRow, WorldState } from '../src/index.ts';
import { G2World, T_PARAMS, g2Command, g2Stage, g2With } from './g2-helpers.ts';
import { indepH } from './helpers.ts';

const PARAMS = g2With({ principals: { pA: ['n/0/0'], pB: ['n/0/1'], pC: ['n/0/2'] }, start: { coin: '10', grain: '4', toolsEvery: '2' } }, T_PARAMS);
const A = 'n/0/0';
const B = 'n/0/1';
const C = 'n/0/2';

type TermJson = Record<string, unknown>;
const deposit = (party: string, resource: string, qty: number): TermJson => ({ kind: 'deposit', party, resource, qty: String(qty) });
const deliver = (party: string, resource: string, qty: number, within: number): TermJson => ({ kind: 'deliver', party, resource, qty: String(qty), within: String(within) });
const pay = (to: string, resource: string, qty: number, after = 0, onDelivery: number | null = null, onBreach: number | null = null): TermJson => ({
  kind: 'pay',
  to,
  resource,
  qty: String(qty),
  after: String(after),
  onDelivery: onDelivery === null ? null : String(onDelivery),
  onBreach: onBreach === null ? null : String(onBreach),
});
const grant = (from: string, to: string, ops: string[], after: number, until: number): TermJson => ({ kind: 'grant', from, to, ops, after: String(after), until: String(until) });
const offer = (key: string, actor: string, parties: string[], acceptBy: number, terms: TermJson[]): object => ({ schema: 'contract-v1', key, actor, parties, acceptBy: String(acceptBy), terms });
const acceptOf = (key: string, actor: string, contract: string): object => ({ schema: 'accept-v1', key, actor, contract });

const contract = (s: WorldState, id: string): ContractRow => {
  const c = s.get('contract', id);
  if (c === undefined) throw new Error(`no contract ${id}`);
  return c;
};
const contractItems = (s: WorldState, actorId: string): ExpRow[] =>
  s
    .rows('exp')
    .filter((r) => r.actorId === actorId && r.kind === 'contract')
    .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
const events = (s: WorldState, actorId: string): string[] => contractItems(s, actorId).map((r) => (r as unknown as { event: string }).event);
const contractDeltas = (commits: readonly CommitBundle[]): CommitBundle['deltas'][number][] => commits.flatMap((c) => c.deltas.filter((d) => d.cause.jobId.startsWith('sys/contract/')));

describe('ids (phase3-rules-m1 §3.1)', () => {
  it('cid = "c/" + the first 24 hex digits of H("contract-id", [p, key]); the escrow is "k/" + the same digits', () => {
    const h = indepH('contract-id', ['pA', 'x1']);
    expect(contractIdOf('pA', 'x1')).toBe(`c/${h.slice(0, 24)}`);
    expect(escrowIdOf(contractIdOf('pA', 'x1'))).toBe(`k/${h.slice(0, 24)}`);
    // the same key of another principal is another contract
    expect(contractIdOf('pB', 'x1')).not.toBe(contractIdOf('pA', 'x1'));
  });
});

describe('an exchange: two deposits and two pays at activation (§5.2, §5.3 a, d, g)', () => {
  const w = new G2World(PARAMS);
  const id = contractIdOf('pA', 'x1');
  const receipt = w.mustAccept('pA', offer('x1', A, [A, B], 5, [deposit(A, 'grain', 3), deposit(B, 'coin', 5), pay(B, 'grain', 3), pay(A, 'coin', 5)]));
  const offered = w.state;
  w.mustAccept('pB', acceptOf('y1', B, id));
  const accepted = w.state;
  const commits = w.tick();

  it('the offer is applied in its commit: a contract row, an "offered" item for the other party, a receipt "applied"', () => {
    expect(receipt).toMatchObject({ kind: 'contract', status: 'applied', reason: null, pc: null, outcome: null });
    expect(contract(offered, id)).toMatchObject({ proposer: A, status: 'offered', accepted: [A], termState: ['open', 'open', 'open', 'open'], lots: [], activeTick: null });
    expect(events(offered, A)).toEqual([]);
    expect(events(offered, B)).toEqual(['offered']);
    // phase3-rules-m1b §6: an offer is one attention level above attention.contract ("notify" → "wake")
    expect(contractItems(offered, B)[0]).toMatchObject({ contract: id, term: null, detail: { proposer: A, parties: [A, B], acceptBy: '5' }, tick: '0', attention: 'wake' });
    expect(contract(accepted, id).accepted).toEqual([A, B]);
    expect(publicReceiptOf(accepted, 'pB', 'y1')).toMatchObject({ kind: 'accept', status: 'applied' });
  });

  it('activates in the next tick and swaps the goods through the escrow, in one delta of the contract', () => {
    expect([w.qty(A, 'grain'), w.qty(A, 'coin'), w.qty(B, 'grain'), w.qty(B, 'coin')]).toEqual(['1', '15', '7', '5']);
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', reason: null, activeTick: '1', endTick: '1', termState: ['done', 'done', 'paid', 'paid'] });
    expect(contract(w.state, id).lots).toEqual([
      { term: '0', party: A, resource: 'grain', qty: '0' },
      { term: '1', party: B, resource: 'coin', qty: '0' },
    ]);
    const escrow = escrowIdOf(id);
    expect(w.state.get('actor', escrow)).toEqual({ actorId: escrow, capabilities: [], kind: 'escrow', status: 'closed' });
    expect([w.qty(escrow, 'grain'), w.qty(escrow, 'coin')]).toEqual(['0', '0']);
    const deltas = contractDeltas(commits);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ cause: { jobId: `sys/contract/${id}`, orderId: null, stage: null }, ops: [], class: 'V', execIndex: '0' });
    // no executed entry for a contract
    expect(commits.flatMap((c) => c.record.executed).filter((e) => e.jobId.includes(id))).toEqual([]);
    expect(w.state.liveContractIds()).toEqual([]);
  });

  it('items in the order of §5.3, every party in the order of parties', () => {
    expect(events(w.state, A)).toEqual(['accepted', 'activated', 'paid', 'paid', 'completed']);
    expect(events(w.state, B)).toEqual(['offered', 'accepted', 'activated', 'paid', 'paid', 'completed']);
    const paid = contractItems(w.state, A).filter((r) => (r as unknown as { event: string }).event === 'paid');
    expect(paid.map((r) => [(r as unknown as { term: string }).term, (r as unknown as { detail: unknown }).detail])).toEqual([
      ['2', { to: B, resource: 'grain', qty: '3' }],
      ['3', { to: A, resource: 'coin', qty: '5' }],
    ]);
  });
});

describe('activation that fails, expiry and withdrawal (§5.3 a)', () => {
  it('a deposit the party cannot make: failed / INSUFFICIENT, nothing moves, no escrow, no delta', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'u1');
    w.mustAccept('pA', offer('u1', A, [A, B], 5, [deposit(A, 'coin', 5), deposit(B, 'coin', 11), pay(A, 'coin', 11), pay(B, 'coin', 5)]));
    w.mustAccept('pB', acceptOf('v1', B, id));
    const before = w.state;
    const commits = w.tick();
    expect(contract(w.state, id)).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', endTick: '1', lots: [], activeTick: null });
    expect(w.state.get('actor', escrowIdOf(id))).toBeUndefined();
    expect([w.qty(A, 'coin'), w.qty(B, 'coin')]).toEqual([before.get('balance', [A, 'coin'])?.qty, before.get('balance', [B, 'coin'])?.qty]);
    expect(contractDeltas(commits)).toEqual([]);
    expect(contractItems(w.state, B).at(-1)).toMatchObject({ event: 'failed', detail: 'INSUFFICIENT' });
  });

  it('not accepted in time: expired at the first tick after acceptBy; withdrawn by any party while offered', () => {
    const w = new G2World(PARAMS);
    const late = contractIdOf('pA', 'e1');
    const gone = contractIdOf('pA', 'e2');
    w.mustAccept('pA', offer('e1', A, [A, B], 2, [deposit(A, 'coin', 1), pay(B, 'coin', 1)]));
    w.mustAccept('pA', offer('e2', A, [A, B], 9, [deposit(A, 'coin', 1), pay(B, 'coin', 1)]));
    w.mustAccept('pB', { schema: 'withdraw-v1', key: 'w1', actor: B, contract: gone });
    w.tick(2);
    expect(contract(w.state, late).status).toBe('offered');
    expect(contract(w.state, gone)).toMatchObject({ status: 'withdrawn', endTick: '1', withdraw: [B] });
    w.tick();
    expect(contract(w.state, late)).toMatchObject({ status: 'expired', endTick: '3' });
    // an acceptance after acceptBy is not available
    expect(w.accept('pB', acceptOf('y9', B, late)).code).toBe('NOT_AVAILABLE');
  });
});

describe('delivery, payment on delivery and breach (§5.3 c, e, g)', () => {
  // a loan: A deposits 6 coin, B gets them at once; B must deliver 6 coin within 3 ticks, which pay A back
  const terms = [deposit(A, 'coin', 6), pay(B, 'coin', 6), deliver(B, 'coin', 6, 3), pay(A, 'coin', 6, 0, 2)];

  it('delivered in time: the delivery pays A at once, and the contract completes', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'l1');
    w.mustAccept('pA', offer('l1', A, [A, B], 5, terms));
    w.mustAccept('pB', acceptOf('m1', B, id));
    w.tick(); // T = 1: active, B has 16 coin
    expect([w.qty(A, 'coin'), w.qty(B, 'coin')]).toEqual(['4', '16']);
    expect(contract(w.state, id).termState).toEqual(['done', 'paid', 'open', 'open']);
    expect(w.accept('pA', { schema: 'fulfil-v1', key: 'f0', actor: A, contract: id, term: '2' }).code).toBe('NOT_AVAILABLE'); // not A's delivery
    w.mustAccept('pB', { schema: 'fulfil-v1', key: 'f1', actor: B, contract: id, term: '2' });
    const commits = w.tick(); // T = 2
    expect([w.qty(A, 'coin'), w.qty(B, 'coin')]).toEqual(['10', '10']);
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', reason: null, termState: ['done', 'paid', 'delivered', 'paid'], fulfil: [], endTick: '2' });
    expect(contractDeltas(commits)).toHaveLength(1);
    expect(events(w.state, B).slice(-3)).toEqual(['delivered', 'paid', 'completed']);
  });

  it('a fulfil without the goods leaves the term open (fulfilFailed to the party); at the deadline it is breached, its pay void', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'l2');
    w.mustAccept('pA', offer('l2', A, [A, B], 5, terms));
    w.mustAccept('pB', acceptOf('m2', B, id));
    w.tick(); // T = 1: active
    // B gives its coin away, then asks to deliver
    w.mustAccept('pB', g2Command('give', B, 99, g2Stage(0, { kind: 'TRANSFER', to: C, resource: 'coin', qty: '16' } as never)));
    w.tick(); // T = 2: the transfer runs (jobs come before the contract phase)
    w.mustAccept('pB', { schema: 'fulfil-v1', key: 'f2', actor: B, contract: id, term: '2' });
    w.tick(); // T = 3: fulfil fails
    expect(contract(w.state, id).termState).toEqual(['done', 'paid', 'open', 'open']);
    expect(events(w.state, B).at(-1)).toBe('fulfilFailed');
    expect(events(w.state, A).at(-1)).not.toBe('fulfilFailed');
    const commits = w.tick(); // T = 4 = activeTick + within: breached
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', reason: 'BREACHED', termState: ['done', 'paid', 'breached', 'void'], endTick: '4' });
    expect(events(w.state, A).slice(-3)).toEqual(['breached', 'void', 'completed']);
    expect(contractItems(w.state, A).at(-1)).toMatchObject({ detail: 'BREACHED' });
    // the escrow closed empty: the state changed (its actor row), so the contract made a delta
    expect(w.state.get('actor', escrowIdOf(id))?.status).toBe('closed');
    expect(contractDeltas(commits)).toHaveLength(1);
  });
});

describe('delegation (§5.3 f, §6)', () => {
  it('after: the owner of "to" gets the authority over "from" from T + 1 to activeTick + until; its command moves the body; revoke ends it', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'g1');
    w.mustAccept('pA', offer('g1', A, [A, B], 5, [grant(A, B, ['command'], 1, 6)]));
    w.mustAccept('pB', acceptOf('h1', B, id));
    w.tick(); // T = 1: active, the grant is not due yet
    expect(contract(w.state, id).termState).toEqual(['open']);
    expect(w.state.get('authority', ['pB', A])).toBeUndefined();
    expect(w.accept('pB', g2Command('b0', A, 60, g2Stage(0, { kind: 'SAY', textB64: 'aGk=' } as never))).code).toBe('NOT_AVAILABLE');
    w.tick(); // T = 2: granted, in force from 3
    expect(w.state.get('authority', ['pB', A])).toEqual({ principalId: 'pB', actorId: A, ops: ['command'], fromTick: '3', untilTick: '7', revision: '0', grant: { contract: id, term: '0' } });
    expect(contract(w.state, id).termState).toEqual(['granted']);
    // E = 3: pB may command A, but neither configure it nor cancel without the "cancel" op
    w.mustAccept('pB', g2Command('b1', A, 60, g2Stage(0, { kind: 'SAY', textB64: 'aGk=' } as never), g2Stage(5, { kind: 'SAY', textB64: 'eW8=' } as never)));
    expect(w.accept('pB', { schema: 'cancel-v2', key: 'x1', targetKey: 'b1' }).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pB', { schema: 'config-v1', key: 'c1', actor: A, routine: null }).code).toBe('NOT_AVAILABLE');
    w.tick(); // T = 3: the first stage runs
    expect(w.outcome('pB', 'b1')).toBe('waiting');
    // the owner of the delegating body revokes (phase3-rules-m1b §4): in the acceptance commit the row goes, the
    // term is revoked and every party hears of it; the contract ends at the next tick
    w.mustAccept('pA', { schema: 'revoke-v1', key: 'r1', actor: A, contract: id, term: '0' });
    expect(w.state.get('authority', ['pB', A])).toBeUndefined();
    expect(contract(w.state, id)).toMatchObject({ status: 'active', termState: ['revoked'] });
    expect(contractItems(w.state, B).at(-1)).toMatchObject({ event: 'revoked', term: '0', tick: '3' });
    expect(w.accept('pA', { schema: 'revoke-v1', key: 'r2', actor: A, contract: id, term: '0' }).code).toBe('NOT_AVAILABLE');
    w.tick(); // T = 4: completed
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', termState: ['revoked'], endTick: '4' });
    w.tick(5);
    expect(w.outcome('pB', 'b1')).toBe('failed:NOT_AVAILABLE');
    expect(events(w.state, B)).toEqual(['offered', 'accepted', 'activated', 'granted', 'revoked', 'completed']);
    // phase3-rules-m1b §5: A's item names the body and hides pB's key; pB's own body B gets one with the key
    const orderItem = (a: string): unknown => w.state.rows('exp').filter((r) => r.actorId === a && r.kind === 'order').at(-1);
    expect(orderItem(A)).toMatchObject({ kind: 'order', actor: A, orderKey: null, routine: false, status: 'failed', reason: 'NOT_AVAILABLE', pc: '1' });
    expect(orderItem(B)).toMatchObject({ kind: 'order', actor: A, orderKey: 'b1', routine: false, status: 'failed', reason: 'NOT_AVAILABLE', pc: '1', attention: 'wake' });
  });

  it('"work" (phase3-rules-m1b §2): plans of MOVE / WORK / CRAFT / SAY only, at acceptance and at every stage', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'gw');
    w.mustAccept('pA', offer('gw', A, [A, B], 5, [grant(A, B, ['cancel', 'work'], 0, 20)]));
    w.mustAccept('pB', acceptOf('hw', B, id));
    w.tick(); // T = 1: granted, in force from 2
    expect(w.state.get('authority', ['pB', A])).toMatchObject({ ops: ['cancel', 'work'], fromTick: '2' });
    const say = { kind: 'SAY', textB64: 'aGk=' } as never;
    const give = { kind: 'TRANSFER', to: B, resource: 'coin', qty: '1' } as never;
    const sell = { kind: 'SELL', resource: 'grain', qty: '1' } as never;
    // a plan with TRANSFER or SELL is not available, wherever the op is; a labour plan is accepted
    expect(w.accept('pB', g2Command('t1', A, 60, g2Stage(0, say), g2Stage(1, give))).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pB', g2Command('t2', A, 60, g2Stage(0, sell))).code).toBe('NOT_AVAILABLE');
    w.mustAccept('pB', g2Command('t3', A, 60, g2Stage(0, say), g2Stage(1, say)));
    w.tick(2);
    expect(w.outcome('pB', 't3')).toBe('completed');
    // the owner still commands anything
    expect(w.accept('pA', g2Command('a1', A, 60, g2Stage(0, give))).code).toBe('ACCEPTED');
  });

  it('until: the row ends at activeTick + until; an authority row the owner of "to" already had makes the activation fail', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'g2');
    w.mustAccept('pA', offer('g2', A, [A, B], 5, [grant(A, B, ['cancel', 'command'], 0, 2)]));
    w.mustAccept('pB', acceptOf('h2', B, id));
    w.tick(); // T = 1: active and granted at once (after 0), from 2 until 3
    expect(w.state.get('authority', ['pB', A])).toMatchObject({ fromTick: '2', untilTick: '3', ops: ['cancel', 'command'] });
    // a second grant of the same body to the same principal cannot activate while the first is in force
    const second = contractIdOf('pB', 'g3');
    w.mustAccept('pB', offer('g3', B, [A, B], 5, [grant(A, B, ['command'], 0, 2)]));
    w.mustAccept('pA', acceptOf('h3', A, second));
    w.tick(); // T = 2
    expect(contract(w.state, second)).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
    w.tick(); // T = 3 = activeTick + until: ended
    expect(w.state.get('authority', ['pB', A])).toBeUndefined();
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', termState: ['ended'], endTick: '3' });
  });
});

describe('mutual cancellation (§5.3 b): open terms void, granted grants ended, the lots back first in first out', () => {
  it('every party withdraws: the remaining lots are refunded per party and resource, and the contract is cancelled', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'k1');
    // A deposits 2 + 3 coin; a pay of 4 to C after 0 takes the first lot and 2 of the second (FIFO); a pay of 1 to
    // B after 9 stays open; a grant stays granted until cancelled
    w.mustAccept(
      'pA',
      offer('k1', A, [A, B, C], 5, [deposit(A, 'coin', 2), deposit(A, 'coin', 3), pay(C, 'coin', 4), pay(B, 'coin', 1, 9), grant(B, A, ['command'], 0, 20)]),
    );
    w.mustAccept('pB', acceptOf('n1', B, id));
    w.mustAccept('pC', acceptOf('n2', C, id));
    w.tick(); // T = 1
    expect(contract(w.state, id).lots).toEqual([
      { term: '0', party: A, resource: 'coin', qty: '0' },
      { term: '1', party: A, resource: 'coin', qty: '1' },
    ]);
    expect(w.state.get('authority', ['pA', B])).toBeDefined();
    for (const [p, a, k] of [
      ['pA', A, 'q1'],
      ['pB', B, 'q2'],
      ['pC', C, 'q3'],
    ] as const) {
      w.mustAccept(p, { schema: 'withdraw-v1', key: k, actor: a, contract: id });
    }
    w.tick(); // T = 2
    expect(contract(w.state, id)).toMatchObject({ status: 'cancelled', reason: null, termState: ['done', 'done', 'paid', 'void', 'ended'], endTick: '2' });
    expect(w.state.get('authority', ['pA', B])).toBeUndefined();
    expect(w.qty(A, 'coin')).toBe('6'); // 10 − 5 + 1 refunded
    expect(w.qty(escrowIdOf(id), 'coin')).toBe('0');
    expect(contractItems(w.state, A).at(-2)).toMatchObject({ event: 'refunded', detail: { resource: 'coin', qty: '1' } });
    expect(events(w.state, B).slice(-3)).toEqual(['void', 'ended', 'cancelled']);
  });
});

describe('admission (§4)', () => {
  it('structure: conservation, a pay on delivery with after ≠ 0, ops out of order, acceptBy out of range, the actor not a party', () => {
    const w = new G2World(PARAMS);
    const bad = (terms: TermJson[], extra: object = {}): string => w.accept('pA', { ...offer('b', A, [A, B], 5, terms), ...extra }).code;
    expect(bad([deposit(A, 'coin', 1), pay(B, 'coin', 2)])).toBe('INVALID_DECLARATION');
    expect(bad([deliver(B, 'coin', 1, 3), pay(A, 'coin', 1)])).toBe('INVALID_DECLARATION'); // a pay not on delivery needs a deposit
    expect(bad([deliver(B, 'coin', 1, 3), pay(A, 'coin', 1, 1, 0)])).toBe('INVALID_DECLARATION');
    expect(bad([deposit(A, 'coin', 1), pay(A, 'coin', 1, 0, 0)])).toBe('INVALID_DECLARATION'); // onDelivery names a deposit
    expect(bad([grant(A, B, ['command', 'cancel'], 0, 1)])).toBe('INVALID_DECLARATION');
    expect(bad([grant(A, A, ['command'], 0, 1)])).toBe('INVALID_DECLARATION');
    expect(bad([grant(A, B, ['command'], 2, 2)])).toBe('INVALID_DECLARATION');
    expect(bad([deposit(A, 'coin', 1)], { acceptBy: '0' })).toBe('INVALID_DECLARATION');
    expect(bad([deposit(A, 'coin', 1)], { parties: [B, C] })).toBe('INVALID_DECLARATION');
    expect(bad([deposit(A, 'silver', 1)])).toBe('INVALID_DECLARATION');
    expect(bad([deposit(A, 'coin', 1), pay(B, 'coin', 1)])).toBe('ACCEPTED');
  });

  it('authority: another principal acting for the body, a non-party accepting, a second offer with the same key', () => {
    const w = new G2World(PARAMS);
    expect(w.accept('pB', offer('o1', A, [A, B], 5, [deposit(A, 'coin', 1), pay(B, 'coin', 1)])).code).toBe('NOT_AVAILABLE');
    w.mustAccept('pA', offer('o1', A, [A, B], 5, [deposit(A, 'coin', 1), pay(B, 'coin', 1)]));
    expect(w.accept('pC', acceptOf('z', C, contractIdOf('pA', 'o1'))).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', acceptOf('z', A, contractIdOf('pA', 'o1'))).code).toBe('NOT_AVAILABLE'); // already accepted
    expect(w.accept('pA', acceptOf('z', A, 'c/000000000000000000000000')).code).toBe('NOT_AVAILABLE');
  });

  it('maxLivePerPrincipal (§12): offers p has accepted and active contracts count, offers that only name p do not; BUSY beyond it; withdraw is not limited', () => {
    const w = new G2World(g2With({ contract: { maxLivePerPrincipal: '1' } }, PARAMS));
    w.mustAccept('pA', offer('o1', A, [A, B], 9, [deposit(A, 'coin', 1), pay(B, 'coin', 1)]));
    const busy = w.accept('pA', offer('o2', A, [A, C], 9, [deposit(A, 'coin', 1), pay(C, 'coin', 1)]));
    expect(busy).toMatchObject({ code: 'BUSY', retryAfterTick: '1' });
    // pB is only named in o1: it may still make an offer of its own, which then counts for it
    expect(w.accept('pB', offer('o3', B, [B, C], 9, [deposit(B, 'coin', 1), pay(C, 'coin', 1)])).code).toBe('ACCEPTED');
    expect(w.accept('pB', acceptOf('a1', B, contractIdOf('pA', 'o1'))).code).toBe('BUSY');
    expect(w.accept('pB', { schema: 'withdraw-v1', key: 'w', actor: B, contract: contractIdOf('pB', 'o3') }).code).toBe('ACCEPTED');
    // once withdrawn (at the next tick), o3 no longer counts and pB may accept o1
    w.tick();
    expect(w.accept('pB', acceptOf('a1', B, contractIdOf('pA', 'o1'))).code).toBe('ACCEPTED');
  });

});

describe('the escrow (§3.2, §12)', () => {
  it('is made at every activation with all five balance rows, keeps them when closed, and takes no TRANSFER', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'es1');
    w.mustAccept('pA', offer('es1', A, [A, B], 5, [grant(A, B, ['command'], 3, 4)]));
    w.mustAccept('pB', acceptOf('es2', B, id));
    w.tick(); // active: a delegation only, yet an escrow
    const escrow = escrowIdOf(id);
    expect(w.state.rows('balance').filter((b) => b.actorId === escrow).map((b) => [b.resource, b.qty])).toEqual([
      ['coin', '0'],
      ['grain', '0'],
      ['ore', '0'],
      ['tools', '0'],
      ['wood', '0'],
    ]);
    // a principal cannot put anything into it
    const k = w.order('pA', A, { kind: 'TRANSFER', to: escrow, resource: 'coin', qty: '1' } as never);
    w.tick();
    expect(w.outcome('pA', k)).toBe('failed:NOT_AVAILABLE');
    w.tick(4); // the grant ends at activeTick + 4: the contract completes and the escrow closes, its rows kept
    expect(w.state.get('actor', escrow)?.status).toBe('closed');
    expect(w.state.rows('balance').filter((b) => b.actorId === escrow)).toHaveLength(5);
  });
});

describe('collateral (phase3-rules-m1b §3)', () => {
  // the example of §3.2, scaled to the start: A lends B 6 coin against 3 grain; B owes 7 coin within 3 ticks
  const terms = [deposit(A, 'coin', 6), pay(B, 'coin', 6), deposit(B, 'grain', 3), deliver(B, 'coin', 7, 3), pay(A, 'coin', 7, 0, 3), pay(A, 'grain', 3, 0, null, 3)];

  it('delivered: the collateral pay is void and the grain goes back to B at the end', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'cl1');
    w.mustAccept('pA', offer('cl1', A, [A, B], 5, terms));
    w.mustAccept('pB', acceptOf('cm1', B, id));
    w.tick(); // T = 1: active; B holds 16 coin and 1 grain
    expect([w.qty(B, 'coin'), w.qty(B, 'grain')]).toEqual(['16', '1']);
    w.mustAccept('pB', { schema: 'fulfil-v1', key: 'cf1', actor: B, contract: id, term: '3' });
    w.tick(); // T = 2
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', reason: null, termState: ['done', 'paid', 'done', 'delivered', 'paid', 'void'] });
    expect([w.qty(A, 'coin'), w.qty(B, 'coin'), w.qty(B, 'grain'), w.qty(A, 'grain')]).toEqual(['11', '9', '4', '4']);
    // items: delivered, its pay, the collateral void, the refund of the grain, completed
    expect(events(w.state, B).slice(-5)).toEqual(['delivered', 'paid', 'void', 'refunded', 'completed']);
  });

  it('breached: the delivery pay is void, and the collateral passes to A', () => {
    const w = new G2World(PARAMS);
    const id = contractIdOf('pA', 'cl2');
    w.mustAccept('pA', offer('cl2', A, [A, B], 5, terms));
    w.mustAccept('pB', acceptOf('cm2', B, id));
    w.tick(4); // T = 4 = activeTick + within
    expect(contract(w.state, id)).toMatchObject({ status: 'completed', reason: 'BREACHED', termState: ['done', 'paid', 'done', 'breached', 'void', 'paid'], endTick: '4' });
    // (each ate 1 grain at the day start, T = 4, before the contract phase)
    expect([w.qty(A, 'coin'), w.qty(A, 'grain'), w.qty(B, 'coin'), w.qty(B, 'grain')]).toEqual(['4', '6', '16', '0']);
    expect(events(w.state, A).slice(-4)).toEqual(['breached', 'void', 'paid', 'completed']);
  });

  it('structure: onBreach names a deliver term, never with onDelivery, after "0"; collateral pays count with deliveries', () => {
    const w = new G2World(PARAMS);
    const code = (ts: TermJson[]): string => w.accept('pA', offer('cs', A, [A, B], 5, ts)).code;
    expect(code([deposit(B, 'grain', 1), deliver(B, 'coin', 1, 3), pay(A, 'grain', 1, 0, null, 0)])).toBe('INVALID_DECLARATION'); // names a deposit
    expect(code([deposit(B, 'grain', 1), deliver(B, 'coin', 1, 3), pay(A, 'grain', 1, 1, null, 1)])).toBe('INVALID_DECLARATION'); // after 1
    expect(code([deposit(B, 'grain', 1), deliver(B, 'coin', 1, 3), pay(A, 'coin', 1, 0, 1, 1)])).toBe('INVALID_DECLARATION'); // both
    // a collateral pay need not be covered by deposits alone (only the first conservation rule)
    expect(code([deliver(B, 'coin', 2, 3), pay(A, 'coin', 2, 0, null, 0)])).toBe('ACCEPTED');
    // onBreach is required (phase3-rules-m1b §9)
    expect(w.accept('pA', offer('cs2', A, [A, B], 5, [deposit(A, 'coin', 1), { kind: 'pay', to: B, resource: 'coin', qty: '1', after: '0', onDelivery: null }])).code).toBe('INVALID_DECLARATION');
  });
});

describe('refusal details name the term and the rule (phase3-rules-m1b §7)', () => {
  it('within beyond maxTicks, and conservation with the sums', () => {
    const w = new G2World(PARAMS);
    const detail = (ts: TermJson[]): string | undefined => {
      const r = w.accept('pA', offer('d', A, [A, B], 5, ts)) as { code: string; detail?: string };
      return r.detail;
    };
    expect(detail([deposit(A, 'coin', 1), deliver(B, 'coin', 1, 99999), pay(A, 'coin', 1)])).toContain('terms[1]: within 99999 exceeds maxTicks');
    expect(detail([deposit(A, 'coin', 100), deliver(B, 'coin', 100, 3), pay(B, 'coin', 210)])).toContain('conservation: coin pays 210 > deposits 100 + delivers 100');
    expect(detail([deposit(A, 'coin', 1), pay(B, 'coin', 1, 0, 0)])).toContain('terms[1]: onDelivery names terms[0], a deposit term, not a deliver term');
  });
});

describe('offered attention (phase3-rules-m1b §6)', () => {
  it('low → notify, wake → wake; the other contract items keep attention.contract', () => {
    const w = new G2World(PARAMS);
    const base = { daily: 'low', heard: 'notify', hungerWake: '3', org: 'notify', orderDone: 'notify', orderFailed: 'wake', research: 'notify', routineStopped: 'wake' };
    w.mustAccept('pB', { schema: 'config-v1', key: 'cb', actor: B, attention: { ...base, contract: 'low' } });
    w.mustAccept('pC', { schema: 'config-v1', key: 'cc', actor: C, attention: { ...base, contract: 'wake' } });
    const id = contractIdOf('pA', 'oa');
    w.mustAccept('pA', offer('oa', A, [A, B, C], 5, [deposit(A, 'coin', 1), pay(B, 'coin', 1)]));
    w.mustAccept('pB', acceptOf('ob', B, id));
    expect(contractItems(w.state, B).map((r) => [(r as unknown as { event: string }).event, r.attention])).toEqual([
      ['offered', 'notify'],
      ['accepted', 'low'],
    ]);
    expect(contractItems(w.state, C).map((r) => r.attention)).toEqual(['wake', 'wake']);
  });
});
