// Organisations (phase3-rules-m2): the ids (§4.1), founding and membership (§5, §6.1, §6.2), decisions (§6.3),
// the treasury, standing payments and dissolution (§6.4–§6.6), the items (§7), organisations as contract parties
// (§8) and the admission limits. Every world here is T_PARAMS (inert markets, no population, no tax) with three
// external bodies of three principals.
import { describe, expect, it } from 'vitest';
import { contractIdOf, escrowIdOf, incarnate, orgIdOf, proposalIdOf } from '../src/index.ts';
import type { ExpRow, OrgRow, ProposalRow, WorldState } from '../src/index.ts';
import { G2World, T_PARAMS, g2Command, g2Stage, g2With } from './g2-helpers.ts';
import { indepH } from './helpers.ts';

const PARAMS = g2With({ principals: { pA: ['n/0/0'], pB: ['n/0/1'], pC: ['n/0/2'] }, start: { coin: '10', grain: '4', toolsEvery: '2' } }, T_PARAMS);
const A = 'n/0/0';
const B = 'n/0/1';
const C = 'n/0/2';
const NAME = Buffer.from('Guild').toString('base64');

const found = (key: string, actor: string, decision: 'head' | 'majority' = 'head', votingTicks = 10): object => ({
  schema: 'org-found-v1',
  key,
  actor,
  nameB64: NAME,
  charter: { decision, votingTicks: String(votingTicks) },
});
const propose = (key: string, actor: string, org: string, action: object): object => ({ schema: 'org-propose-v1', key, actor, org, action });
const vote = (key: string, actor: string, proposal: string, v: 'yes' | 'no'): object => ({ schema: 'org-vote-v1', key, actor, proposal, vote: v });
const join = (key: string, actor: string, org: string): object => ({ schema: 'org-join-v1', key, actor, org });

const orgRow = (s: WorldState, id: string): OrgRow => {
  const o = s.get('org', id);
  if (o === undefined) throw new Error(`no org ${id}`);
  return o;
};
const proposal = (s: WorldState, id: string): ProposalRow => {
  const q = s.get('proposal', id);
  if (q === undefined) throw new Error(`no proposal ${id}`);
  return q;
};
const orgItems = (s: WorldState, actorId: string): ExpRow[] =>
  s
    .rows('exp')
    .filter((r) => r.actorId === actorId && r.kind === 'org')
    .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
const events = (s: WorldState, actorId: string): string[] => orgItems(s, actorId).map((r) => (r as unknown as { event: string }).event);

/** A world where pA's A has founded `key` (active from T = 1) and admitted B, who joined. */
function withMembers(decision: 'head' | 'majority' = 'head', votingTicks = 10): { w: G2World; org: string } {
  const w = new G2World(PARAMS);
  const org = orgIdOf('pA', 'o');
  w.mustAccept('pA', found('o', A, decision, votingTicks));
  w.tick();
  w.mustAccept('pA', propose('pa', A, org, { kind: 'admit', actor: B }));
  if (decision === 'majority') w.tick(); // passed at once (one member, its yes)
  w.tick();
  w.mustAccept('pB', join('jb', B, org));
  return { w, org };
}

describe('ids (§4.1)', () => {
  it('orgId = "g/" + 24 hex of H("org-id", [p, key]); proposalId = "q/" + 24 hex of H("proposal-id", [p, key])', () => {
    expect(orgIdOf('pA', 'o')).toBe(`g/${indepH('org-id', ['pA', 'o']).slice(0, 24)}`);
    expect(proposalIdOf('pA', 'o')).toBe(`q/${indepH('proposal-id', ['pA', 'o']).slice(0, 24)}`);
  });
});

describe('founding and membership (§5.2, §5.5–§5.7, §6.1, §6.2)', () => {
  it('founding: an org row "founding" at acceptance; at the next tick its actor and five empty balance rows, one delta', () => {
    const w = new G2World(PARAMS);
    const org = orgIdOf('pA', 'o');
    const receipt = w.mustAccept('pA', found('o', A));
    expect(receipt).toMatchObject({ kind: 'org-found', status: 'applied' });
    expect(orgRow(w.state, org)).toEqual({
      orgId: org,
      nameB64: NAME,
      founder: A,
      status: 'founding',
      charter: { decision: 'head', votingTicks: '10' },
      head: A,
      members: [{ actor: A, joinedTick: '1' }],
      invited: [],
      wages: [],
      wageSeq: '0',
      createdTick: null,
      endTick: null,
    });
    expect(w.state.get('actor', org)).toBeUndefined();
    expect(orgItems(w.state, A)).toMatchObject([{ event: 'founded', org, proposal: null, detail: null, tick: '0' }]); // in the acceptance commit
    const [commit] = w.tick();
    expect(orgRow(w.state, org)).toMatchObject({ status: 'active', createdTick: '1' });
    expect(w.state.get('actor', org)).toEqual({ actorId: org, capabilities: [], kind: 'org', status: 'active' });
    expect(w.state.rows('balance').filter((b) => b.actorId === org).map((b) => b.qty)).toEqual(['0', '0', '0', '0', '0']);
    const deltas = commit!.deltas.filter((d) => d.cause.jobId === `sys/org/${org}`);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ class: 'V', ops: [], rng: [], cause: { orderId: null, stage: null }, execIndex: String(commit!.record.executed.length) });
    expect(events(w.state, A)).toEqual(['founded']);
  });

  it('invite, join, decline; a head who leaves passes the headship to the first member who stays', () => {
    const { w, org } = withMembers();
    expect(orgRow(w.state, org).members.map((m) => m.actor)).toEqual([A, B]);
    // C is invited and declines; B is head after A leaves
    w.mustAccept('pA', propose('pc', A, org, { kind: 'admit', actor: C }));
    w.tick();
    expect(orgRow(w.state, org).invited).toEqual([C]);
    expect(orgItems(w.state, C).at(-1)).toMatchObject({ event: 'invited', detail: { nameB64: NAME, charter: { decision: 'head', votingTicks: '10' }, members: [A, B] }, attention: 'wake' });
    w.mustAccept('pC', { schema: 'org-decline-v1', key: 'dc', actor: C, org });
    expect(orgRow(w.state, org).invited).toEqual([]);
    expect(w.accept('pC', join('jc', C, org)).code).toBe('NOT_AVAILABLE');
    w.mustAccept('pA', { schema: 'org-leave-v1', key: 'la', actor: A, org });
    expect(orgRow(w.state, org)).toMatchObject({ head: B, members: [{ actor: B }] });
    expect(orgItems(w.state, A).at(-1)).toMatchObject({ event: 'left', detail: { actor: A, reason: 'LEFT' } });
    expect(events(w.state, B).slice(-2)).toEqual(['declined', 'left']);
  });

  it('a member whose body has ended leaves with NO_BODY, the headship with it; the organisation stays active and empty', () => {
    // incarnated bodies of 6 ticks (genesis bodies live for 10^9 ticks)
    const w = new G2World(g2With({ population: { start: '100' }, muse: { lifespanTicks: '6' } }, PARAMS));
    const incarnated = (principal: string): string => {
      const r = incarnate(w.state, w.env, principal, 's/0');
      if (r.code !== 'INCARNATED') throw new Error(r.code);
      w.state = r.state;
      w.commits.push(r.commit);
      return r.actorId;
    };
    const m = incarnated('pM'); // born at 0, ends at 6
    const org = orgIdOf('pA', 'o');
    w.mustAccept('pA', found('o', A));
    w.tick(); // active
    w.mustAccept('pA', propose('pa', A, org, { kind: 'admit', actor: m }));
    w.tick();
    w.mustAccept('pM', join('jm', m, org));
    w.mustAccept('pA', { schema: 'org-leave-v1', key: 'la', actor: A, org }); // m is head now
    expect(orgRow(w.state, org)).toMatchObject({ head: m, members: [{ actor: m }] });
    w.tickTo(6); // m's body ends at 6
    expect(orgRow(w.state, org)).toMatchObject({ status: 'active', members: [], head: null });
    expect(orgItems(w.state, m).at(-1)).toMatchObject({ event: 'left', detail: { actor: m, reason: 'NO_BODY' } });
    // (§6.1's other branch, a founder dead when founding takes effect, cannot happen: acceptance needed E < body.end
    // and founding takes effect at T = E)
  });
});

describe('decisions (§5.3, §5.4, §6.3)', () => {
  it('head: the head’s own proposal passes at once; another’s waits for the head’s vote; the head’s no rejects (VOTED_DOWN)', () => {
    const { w, org } = withMembers();
    const p1 = proposalIdOf('pB', 'x1');
    const E = BigInt(w.state.head().tick) + 1n;
    w.mustAccept('pB', propose('x1', B, org, { kind: 'charter', decision: 'head', votingTicks: '5' }));
    expect(proposal(w.state, p1)).toMatchObject({ status: 'open', votes: { [B]: 'yes' }, openedTick: E.toString(), closeTick: (E + 10n).toString() });
    w.mustAccept('pA', vote('v1', A, p1, 'no'));
    expect(proposal(w.state, p1)).toMatchObject({ status: 'rejected', reason: 'VOTED_DOWN' });
    expect(orgItems(w.state, B).at(-1)).toMatchObject({ event: 'rejected', proposal: p1, detail: 'VOTED_DOWN' });
    const p2 = proposalIdOf('pA', 'x2');
    w.mustAccept('pA', propose('x2', A, org, { kind: 'charter', decision: 'majority', votingTicks: '3' }));
    expect(proposal(w.state, p2)).toMatchObject({ status: 'passed', passedTick: E.toString() });
    w.tick();
    expect(proposal(w.state, p2).status).toBe('executed');
    expect(orgRow(w.state, org).charter).toEqual({ decision: 'majority', votingTicks: '3' });
  });

  it('majority: 2y > n passes, 2x ≥ n rejects, otherwise expiry at closeTick; a charter change binds later proposals only', () => {
    const { w, org } = withMembers('majority', 3);
    w.mustAccept('pA', propose('pc', A, org, { kind: 'admit', actor: C }));
    w.mustAccept('pB', vote('vc', B, proposalIdOf('pA', 'pc'), 'yes'));
    w.tick();
    w.mustAccept('pC', join('jc', C, org)); // three members
    const t = BigInt(w.state.head().tick);
    // one yes of three: open; a second yes passes
    const p1 = proposalIdOf('pA', 'm1');
    w.mustAccept('pA', propose('m1', A, org, { kind: 'charter', decision: 'head', votingTicks: '3' }));
    expect(proposal(w.state, p1).status).toBe('open');
    // a proposal nobody else votes on expires at closeTick (E + 3)
    const p2 = proposalIdOf('pB', 'm2');
    w.mustAccept('pB', propose('m2', B, org, { kind: 'dissolve' }));
    // the members whose own vote is awaited hear of it one level up
    expect(orgItems(w.state, C).at(-1)).toMatchObject({ event: 'proposed', attention: 'wake' });
    expect(orgItems(w.state, B).at(-1)).toMatchObject({ event: 'proposed', attention: 'notify' });
    w.mustAccept('pC', vote('v1', C, p1, 'yes'));
    expect(proposal(w.state, p1)).toMatchObject({ status: 'passed', passedTick: (t + 1n).toString() });
    // two no of three reject
    const p3 = proposalIdOf('pC', 'm3');
    w.mustAccept('pC', propose('m3', C, org, { kind: 'head', actor: C }));
    w.mustAccept('pA', vote('v2', A, p3, 'no'));
    w.mustAccept('pB', vote('v3', B, p3, 'no'));
    expect(proposal(w.state, p3)).toMatchObject({ status: 'rejected', reason: 'VOTED_DOWN' });
    w.tick(); // p1 executes: the charter is now head; p2 is judged by majority still open
    expect(orgRow(w.state, org).charter.decision).toBe('head');
    expect(proposal(w.state, p2).status).toBe('open');
    w.tick(3); // closeTick = t + 1 + 3
    expect(proposal(w.state, p2)).toMatchObject({ status: 'rejected', reason: 'EXPIRED' });
  });

  it('a vote is refused to non-members, to a member who has voted, and on a closed proposal', () => {
    const { w, org } = withMembers();
    const p = proposalIdOf('pB', 'n1');
    w.mustAccept('pB', propose('n1', B, org, { kind: 'dissolve' }));
    expect(w.accept('pC', vote('z1', C, p, 'yes')).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pB', vote('z2', B, p, 'no')).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pC', propose('z3', C, org, { kind: 'dissolve' })).code).toBe('NOT_AVAILABLE');
    w.mustAccept('pA', vote('z4', A, p, 'no'));
    expect(w.accept('pA', vote('z5', A, p, 'yes')).code).toBe('NOT_AVAILABLE');
  });
});

describe('treasury, standing payments, dissolution (§4.2, §6.4–§6.6)', () => {
  it('members fill the treasury by TRANSFER; pay moves it out, or fails INSUFFICIENT', () => {
    const { w, org } = withMembers();
    w.run('pB', B, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '7' } as never);
    expect(w.qty(org, 'coin')).toBe('7');
    // both pass at the same tick: they run in proposalId order, and the second finds the treasury short
    const [ok, short] = [proposalIdOf('pA', 'pay1'), proposalIdOf('pA', 'pay2')].sort();
    w.mustAccept('pA', propose('pay1', A, org, { kind: 'pay', to: C, resource: 'coin', qty: '5' }));
    w.mustAccept('pA', propose('pay2', A, org, { kind: 'pay', to: C, resource: 'coin', qty: '5' }));
    w.tick();
    expect([proposal(w.state, ok!).status, proposal(w.state, short!)]).toEqual(['executed', expect.objectContaining({ status: 'failed', reason: 'INSUFFICIENT' })]);
    expect([w.qty(org, 'coin'), w.qty(C, 'coin')]).toEqual(['2', '15']);
    expect(events(w.state, B).slice(-2)).toEqual(['executed', 'failed']);
  });

  it('a wage is paid every everyTicks while the treasury holds enough, unpaid otherwise, and ends after untilTick', () => {
    const { w, org } = withMembers();
    w.run('pB', B, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '3' } as never);
    const t = BigInt(w.state.head().tick);
    w.mustAccept('pA', propose('w1', A, org, { kind: 'wage', to: C, resource: 'coin', qty: '2', everyTicks: '2', untilTick: (t + 6n).toString() }));
    w.tick(); // executed at t + 1: wageId 0, nextTick t + 3
    expect(orgRow(w.state, org).wages).toEqual([{ wageId: '0', to: C, resource: 'coin', qty: '2', everyTicks: '2', nextTick: (t + 3n).toString(), untilTick: (t + 6n).toString() }]);
    w.tick(8);
    // paid at t + 3 (3 → 1), unpaid at t + 5 (1 < 2), ended at t + 7
    expect(w.qty(C, 'coin')).toBe('12');
    expect(orgRow(w.state, org).wages).toEqual([]);
    expect(events(w.state, C).filter((e) => e.startsWith('wage'))).toEqual(['wagePaid', 'wageUnpaid', 'wageEnded']);
    expect(events(w.state, A).filter((e) => e.startsWith('wage'))).toEqual(['wagePaid', 'wageUnpaid', 'wageEnded']);
  });

  it('dissolution shares the treasury evenly in members order, the rest one each from the first; open proposals are rejected', () => {
    const { w, org } = withMembers();
    w.run('pB', B, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '7' } as never);
    w.run('pA', A, { kind: 'TRANSFER', to: org, resource: 'grain', qty: '1' } as never);
    const open = proposalIdOf('pB', 'o1');
    w.mustAccept('pB', propose('o1', B, org, { kind: 'head', actor: B }));
    const coinA = BigInt(w.qty(A, 'coin'));
    const coinB = BigInt(w.qty(B, 'coin'));
    const grainA = BigInt(w.qty(A, 'grain'));
    w.mustAccept('pA', propose('d', A, org, { kind: 'dissolve' }));
    w.tick();
    expect(orgRow(w.state, org)).toMatchObject({ status: 'dissolved', endTick: w.state.head().tick });
    expect(w.state.get('actor', org)?.status).toBe('dissolved');
    expect([BigInt(w.qty(A, 'coin')) - coinA, BigInt(w.qty(B, 'coin')) - coinB, BigInt(w.qty(A, 'grain')) - grainA]).toEqual([4n, 3n, 1n]);
    expect(w.state.rows('balance').filter((b) => b.actorId === org).every((b) => b.qty === '0')).toBe(true);
    expect(proposal(w.state, open)).toMatchObject({ status: 'rejected', reason: 'DISSOLVED' });
    expect(orgItems(w.state, B).find((r) => (r as unknown as { event: string }).event === 'dissolved')).toMatchObject({ detail: { coin: '3' } }); // what moved, nothing for resources it got none of
    // nothing more goes into a dissolved organisation by TRANSFER
    const { key } = w.run('pB', B, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '1' } as never);
    expect(w.outcome('pB', key)).toBe('failed:NOT_AVAILABLE');
  });
});

describe('organisations as contract parties (§8)', () => {
  it('the organisation offers through a proposal: its deposit leaves the treasury, a pay lands there, every member hears of it', () => {
    const { w, org } = withMembers();
    w.run('pB', B, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '6' } as never);
    const q = proposalIdOf('pA', 'off');
    const cid = contractIdOf(org, q);
    w.mustAccept('pA', propose('off', A, org, {
      kind: 'offer',
      contract: {
        parties: [org, C],
        acceptBy: (BigInt(w.state.head().tick) + 5n).toString(),
        terms: [
          { kind: 'deposit', party: org, resource: 'coin', qty: '6' },
          { kind: 'deposit', party: C, resource: 'grain', qty: '2' },
          { kind: 'pay', to: C, resource: 'coin', qty: '6', after: '0', onDelivery: null, onBreach: null },
          { kind: 'pay', to: org, resource: 'grain', qty: '2', after: '0', onDelivery: null, onBreach: null },
        ],
      },
    }));
    w.tick(); // executed: the contract is offered by the organisation
    expect(w.state.get('contract', cid)).toMatchObject({ proposer: org, accepted: [org], status: 'offered' });
    w.mustAccept('pC', { schema: 'accept-v1', key: 'ac', actor: C, contract: cid });
    w.tick(); // activates and swaps
    expect(w.state.get('contract', cid)).toMatchObject({ status: 'completed' });
    expect([w.qty(org, 'coin'), w.qty(org, 'grain')]).toEqual(['0', '2']);
    expect(w.qty(escrowIdOf(cid), 'coin')).toBe('0');
    // contract items reach both members, naming the organisation
    for (const member of [A, B]) {
      const items = w.state
        .rows('exp')
        .filter((r) => r.actorId === member && r.kind === 'contract')
        .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1))
        .map((r) => (r as unknown as { event: string }).event);
      expect(items).toEqual(['accepted', 'activated', 'paid', 'paid', 'completed']);
    }
  });

  it('accept, fulfil and withdraw of an organisation go through proposals; an organisation cannot be a party to a delegation', () => {
    const { w, org } = withMembers();
    const cid = contractIdOf('pC', 'k');
    const acceptBy = (BigInt(w.state.head().tick) + 6n).toString();
    // C offers: the organisation delivers 1 coin within 5 ticks, C pays 2 grain on delivery
    w.mustAccept('pC', { schema: 'contract-v1', key: 'k', actor: C, parties: [C, org], acceptBy, terms: [
      { kind: 'deposit', party: C, resource: 'grain', qty: '2' },
      { kind: 'deliver', party: org, resource: 'coin', qty: '1', within: '5' },
      { kind: 'pay', to: org, resource: 'grain', qty: '2', after: '0', onDelivery: '1', onBreach: null },
    ] });
    expect(w.accept('pC', { schema: 'contract-v1', key: 'kg', actor: C, parties: [C, org], acceptBy, terms: [{ kind: 'grant', from: C, to: org, ops: ['command'], after: '0', until: '3' }] }).code).toBe('NOT_AVAILABLE');
    w.run('pA', A, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '1' } as never);
    w.mustAccept('pA', propose('acc', A, org, { kind: 'accept', contract: cid }));
    w.tick(2); // accepted, then active
    expect(w.state.get('contract', cid)?.status).toBe('active');
    w.mustAccept('pA', propose('ful', A, org, { kind: 'fulfil', contract: cid, term: '1' }));
    w.tick(2); // fulfil asked, then delivered from the treasury
    expect(w.state.get('contract', cid)).toMatchObject({ status: 'completed', termState: ['done', 'delivered', 'paid'] });
    expect(w.qty(org, 'grain')).toBe('2');
    // withdraw of a finished contract fails NOT_AVAILABLE
    const wq = proposalIdOf('pA', 'wd');
    w.mustAccept('pA', propose('wd', A, org, { kind: 'withdraw', contract: cid }));
    w.tick();
    expect(proposal(w.state, wq)).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
  });
});

describe('admission (§5)', () => {
  it('structure: names, charters, actions', () => {
    const w = new G2World(PARAMS);
    const code = (body: object): string => w.accept('pA', body).code;
    expect(code({ ...found('s1', A), nameB64: '' })).toBe('INVALID_DECLARATION');
    expect(code({ ...found('s1', A), nameB64: Buffer.from('x'.repeat(65)).toString('base64') })).toBe('INVALID_DECLARATION');
    expect(code(found('s1', A, 'head', 0))).toBe('INVALID_DECLARATION');
    expect(code({ ...found('s1', A), charter: { decision: 'vote', votingTicks: '1' } })).toBe('INVALID_DECLARATION');
    const org = orgIdOf('pA', 'o');
    expect(code(propose('s2', A, org, { kind: 'pay', to: B, resource: 'coin', qty: '0' }))).toBe('INVALID_DECLARATION');
    expect(code(propose('s3', A, org, { kind: 'wage', to: B, resource: 'coin', qty: '1', everyTicks: '0', untilTick: '5' }))).toBe('INVALID_DECLARATION');
    expect(code(propose('s4', A, org, { kind: 'offer', contract: { parties: [B, C], acceptBy: '5', terms: [{ kind: 'deposit', party: B, resource: 'coin', qty: '1' }] } }))).toBe('INVALID_DECLARATION'); // the organisation is not a party
    expect(code(propose('s5', A, org, { kind: 'fly' }))).toBe('INVALID_DECLARATION');
  });

  it('BUSY: orgMaxPerPrincipal live affiliations, orgMaxOpenProposals open or passed proposals', () => {
    const w = new G2World(PARAMS);
    for (const k of ['a', 'b', 'c', 'd']) w.mustAccept('pA', found(k, A));
    expect(w.accept('pA', found('e', A))).toMatchObject({ code: 'BUSY' });
    w.tick();
    const org = orgIdOf('pA', 'a');
    w.mustAccept('pA', propose('ch', A, org, { kind: 'charter', decision: 'majority', votingTicks: '50' }));
    w.tick();
    w.mustAccept('pA', propose('ad', A, org, { kind: 'admit', actor: B }));
    w.tick(); // B invited; with two members, A's proposals now wait for votes
    w.mustAccept('pB', join('jb', B, org));
    w.tick();
    for (let i = 0; i < 16; i++) {
      if (i % 4 === 0) w.tick(); // at most maxAdmissionsPerPrincipalPerTick a tick
      w.mustAccept('pA', propose(`q${String(i)}`, A, org, { kind: 'dissolve' }));
    }
    expect(w.accept('pA', propose('q16', A, org, { kind: 'dissolve' }))).toMatchObject({ code: 'BUSY' });
  });
});

describe('a delegate acts for a body, never for an organisation', () => {
  it('an org envelope needs the body’s owner', () => {
    const w = new G2World(PARAMS);
    expect(w.accept('pB', found('o', A)).code).toBe('NOT_AVAILABLE');
    // a command by a delegate is unaffected (r12 rules)
    expect(w.accept('pB', g2Command('c', A, 9, g2Stage(0, { kind: 'SAY', textB64: 'aGk=' } as never))).code).toBe('NOT_AVAILABLE');
  });
});

describe('the rulings of phase3-rules-m2 §12', () => {
  it('a founder who left before founding took effect: the organisation dissolves without an actor', () => {
    const w = new G2World(PARAMS);
    const org = orgIdOf('pA', 'o');
    w.mustAccept('pA', found('o', A));
    w.mustAccept('pA', { schema: 'org-leave-v1', key: 'l', actor: A, org });
    w.tick();
    expect(orgRow(w.state, org)).toMatchObject({ status: 'dissolved', endTick: '1', members: [], head: null });
    expect(w.state.get('actor', org)).toBeUndefined();
  });

  it('wageIds come from wageSeq and are never reused', () => {
    const { w, org } = withMembers();
    const until = (BigInt(w.state.head().tick) + 50n).toString();
    const wage = (key: string): unknown => w.mustAccept('pA', propose(key, A, org, { kind: 'wage', to: C, resource: 'coin', qty: '1', everyTicks: '20', untilTick: until }));
    wage('w1');
    w.tick();
    w.mustAccept('pA', propose('s1', A, org, { kind: 'stopWage', wageId: '0' }));
    w.tick();
    wage('w2');
    w.tick();
    expect(orgRow(w.state, org)).toMatchObject({ wageSeq: '2', wages: [{ wageId: '1' }] });
  });

  it('pay and wage go to a person or an organisation with an org row: not to an escrow or a settlement', () => {
    const { w, org } = withMembers();
    expect(w.accept('pA', propose('x1', A, org, { kind: 'pay', to: 's/0', resource: 'coin', qty: '1' })).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', propose('x2', A, org, { kind: 'wage', to: 'k/000000000000000000000000', resource: 'coin', qty: '1', everyTicks: '2', untilTick: '20' })).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', propose('x3', A, org, { kind: 'pay', to: org, resource: 'coin', qty: '1' })).code).toBe('ACCEPTED');
  });

  it('an organisation without members rejects nothing by votes: its open proposals expire', () => {
    const { w, org } = withMembers('majority', 4);
    const q = proposalIdOf('pB', 'z');
    w.mustAccept('pB', propose('z', B, org, { kind: 'dissolve' }));
    w.mustAccept('pA', { schema: 'org-leave-v1', key: 'la', actor: A, org });
    w.mustAccept('pB', { schema: 'org-leave-v1', key: 'lb', actor: B, org });
    w.tick();
    expect(proposal(w.state, q).status).toBe('open');
    w.tick(4);
    expect(proposal(w.state, q)).toMatchObject({ status: 'rejected', reason: 'EXPIRED' });
  });

  it('an offer is checked against its deadline again when it is executed', () => {
    const { w, org } = withMembers('majority', 5);
    const q = proposalIdOf('pA', 'off');
    const acceptBy = (BigInt(w.state.head().tick) + 2n).toString();
    w.mustAccept('pA', propose('off', A, org, { kind: 'offer', contract: { parties: [org, C], acceptBy, terms: [{ kind: 'deposit', party: C, resource: 'coin', qty: '1' }, { kind: 'pay', to: org, resource: 'coin', qty: '1', after: '0', onDelivery: null, onBreach: null }] } }));
    w.tick(2);
    w.mustAccept('pB', vote('v', B, q, 'yes')); // passes now; executed at acceptBy + 1
    w.tick();
    expect(proposal(w.state, q)).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
  });
});

describe('a founding organisation as the recipient (phase3-rules-m2 §12)', () => {
  it('is accepted at proposal (it has an org row); at execution it must be active: a pay fails NOT_AVAILABLE, a wage is unpaid', () => {
    const { w, org } = withMembers();
    w.run('pB', B, { kind: 'TRANSFER', to: org, resource: 'coin', qty: '6' } as never);
    // C founds another organisation and leaves it again before it takes effect: it will dissolve
    const other = orgIdOf('pC', 'g');
    w.mustAccept('pC', found('g', C));
    const pay = proposalIdOf('pA', 'pg');
    w.mustAccept('pA', propose('pg', A, org, { kind: 'pay', to: other, resource: 'coin', qty: '1' }));
    expect(orgRow(w.state, other).status).toBe('founding');
    w.mustAccept('pC', { schema: 'org-leave-v1', key: 'lg', actor: C, org: other });
    w.tick();
    expect(orgRow(w.state, other).status).toBe('dissolved');
    expect(proposal(w.state, pay)).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
    // a wage to a third organisation, founding when proposed: paid once it is active, unpaid once it has dissolved
    const third = orgIdOf('pC', 'h');
    w.mustAccept('pC', found('h', C));
    const t = BigInt(w.state.head().tick);
    w.mustAccept('pA', propose('wh', A, org, { kind: 'wage', to: third, resource: 'coin', qty: '1', everyTicks: '2', untilTick: (t + 20n).toString() }));
    w.tick(3); // the wage is set at t + 1, paid at t + 3
    expect(w.qty(third, 'coin')).toBe('1');
    w.mustAccept('pC', propose('dh', C, third, { kind: 'dissolve' }));
    w.tick(3); // dissolved at the next tick, then the wage at t + 5 is unpaid
    expect(orgRow(w.state, third).status).toBe('dissolved');
    expect(events(w.state, A).filter((e) => e.startsWith('wage'))).toEqual(['wagePaid', 'wageUnpaid']);
  });
});
