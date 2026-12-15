// phase3-rules-m2 §11, as properties of random histories of foundings, proposals of every non-contract kind,
// votes, joins, leaves, declines, TRANSFERs into treasuries and ticks among four bodies of four principals,
// checked at every commit:
//  - the organisation phase neither creates nor destroys resources (each of its deltas conserves each resource;
//    the ledger balances);
//  - every proposal leaves "open" once, and a passed one becomes executed or failed once;
//  - an organisation never has more than orgMaxMembers members; its head is a member or null;
//  - a dissolved organisation's treasury changes only by what its contracts pay it (no TRANSFER, no wage, no pay).
// And (phase3-rules-m1b §7 pattern) the scheduled organisation phase gives the same history as the naive one.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { ORG_MAX_MEMBERS, accept, genesis, makeWorldEnv, orgIdOf, proposalIdOf, testRegistry, tick, tickR13Naive } from '../src/index.ts';
import type { CommitBundle, WorldState } from '../src/index.ts';
import { G2_SEED, T_PARAMS, g2With } from './g2-helpers.ts';
import { fcParams } from './history.ts';

vi.setConfig({ testTimeout: 600_000 });

const BODIES = ['n/0/0', 'n/0/1', 'n/0/2', 'n/0/3'] as const;
const OWNERS = ['pA', 'pB', 'pC', 'pD'] as const;
const PARAMS = g2With({ principals: { pA: ['n/0/0'], pB: ['n/0/1'], pC: ['n/0/2'], pD: ['n/0/3'] }, start: { coin: '8', grain: '4', toolsEvery: '2' } }, T_PARAMS);
const RESOURCES = ['coin', 'grain', 'tools'] as const;

type ActionSpec =
  | { k: 'pay'; to: number; r: number; q: number }
  | { k: 'admit' | 'expel' | 'head'; who: number }
  | { k: 'wage'; to: number; r: number; q: number; every: number; span: number }
  | { k: 'stopWage'; id: number }
  | { k: 'charter'; majority: boolean; ticks: number }
  | { k: 'dissolve' };
type Action =
  | { t: 'found'; by: number; key: number; majority: boolean; ticks: number }
  | { t: 'propose'; by: number; org: number; action: ActionSpec }
  | { t: 'vote'; by: number; pick: number; yes: boolean }
  | { t: 'join' | 'leave' | 'decline'; by: number; org: number }
  | { t: 'give'; by: number; org: number; r: number; q: number }
  | { t: 'recruit'; org: number; who: number }
  | { t: 'veto'; pick: number }
  | { t: 'tick'; n: number };

const actionSpec: fc.Arbitrary<ActionSpec> = fc.oneof(
  fc.record({ k: fc.constant('pay' as const), to: fc.nat(4), r: fc.nat(2), q: fc.integer({ min: 1, max: 4 }) }),
  fc.record({ k: fc.constantFrom('admit' as const, 'expel' as const, 'head' as const), who: fc.nat(3) }),
  fc.record({ k: fc.constant('wage' as const), to: fc.nat(4), r: fc.nat(2), q: fc.integer({ min: 1, max: 3 }), every: fc.integer({ min: 1, max: 4 }), span: fc.nat(12) }),
  fc.record({ k: fc.constant('stopWage' as const), id: fc.nat(2) }),
  fc.record({ k: fc.constant('charter' as const), majority: fc.boolean(), ticks: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ k: fc.constant('dissolve' as const) }),
);
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ t: fc.constant('found' as const), by: fc.nat(3), key: fc.nat(3), majority: fc.boolean(), ticks: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('propose' as const), by: fc.nat(3), org: fc.nat(30), action: actionSpec }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('vote' as const), by: fc.nat(3), pick: fc.nat(30), yes: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constantFrom('join' as const, 'leave' as const, 'decline' as const), by: fc.nat(3), org: fc.nat(30) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('give' as const), by: fc.nat(3), org: fc.nat(30), r: fc.nat(2), q: fc.integer({ min: 1, max: 4 }) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('tick' as const), n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('recruit' as const), org: fc.nat(30), who: fc.nat(3) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('veto' as const), pick: fc.nat(30) }) },
);

type Tick = (state: WorldState, env: ReturnType<typeof makeWorldEnv>) => { state: WorldState; commit: CommitBundle };

/** Run a random history; `onCommit` sees every commit. Returns the final state and every log head. */
function drive(actions: readonly Action[], tickFn: Tick, onCommit: (before: WorldState, after: WorldState, commit: CommitBundle) => void): { state: WorldState; heads: string[] } {
  const env = makeWorldEnv(G2_SEED, PARAMS, testRegistry());
  let state = genesis(env).state;
  const heads: string[] = [];
  const orgs: string[] = [];
  const proposals: string[] = [];
  let keys = 0;
  const step = (next: { state: WorldState; commit: CommitBundle }): void => {
    onCommit(state, next.state, next.commit);
    state = next.state;
    heads.push(state.logHead);
  };
  const send = (as: string, body: object): boolean => {
    const r = accept(state, env, as, JSON.stringify(body));
    if (r.code !== 'ACCEPTED') return false;
    step(r);
    return true;
  };
  const pickOrg = (n: number): string | undefined => orgs[n % Math.max(1, orgs.length)];
  for (const a of actions) {
    const E = BigInt(state.head().tick) + 1n;
    keys += 1;
    const key = `k${String(keys)}`;
    switch (a.t) {
      case 'found': {
        const body = { schema: 'org-found-v1', key: `o${String(a.key)}`, actor: BODIES[a.by], nameB64: 'R3VpbGQ=', charter: { decision: a.majority ? 'majority' : 'head', votingTicks: String(a.ticks) } };
        if (send(OWNERS[a.by]!, body)) orgs.push(orgIdOf(OWNERS[a.by]!, body.key));
        break;
      }
      case 'propose': {
        const org = pickOrg(a.org);
        if (org === undefined) break;
        // mostly a member proposes (the a.by-th member), sometimes an outsider
        const members = state.get('org', org)?.members.map((m) => BODIES.indexOf(m.actor as (typeof BODIES)[number])) ?? [];
        const by = members.length > 0 && a.by < 3 ? members[a.by % members.length]! : a.by;
        const s = a.action;
        const target = (i: number): string => (i < 4 ? BODIES[i]! : org);
        const action =
          s.k === 'pay'
            ? { kind: 'pay', to: target(s.to), resource: RESOURCES[s.r], qty: String(s.q) }
            : s.k === 'wage'
              ? { kind: 'wage', to: target(s.to), resource: RESOURCES[s.r], qty: String(s.q), everyTicks: String(s.every), untilTick: String(E + BigInt(s.span)) }
              : s.k === 'stopWage'
                ? { kind: 'stopWage', wageId: String(s.id) }
                : s.k === 'charter'
                  ? { kind: 'charter', decision: s.majority ? 'majority' : 'head', votingTicks: String(s.ticks) }
                  : s.k === 'dissolve'
                    ? { kind: 'dissolve' }
                    : { kind: s.k, actor: BODIES[s.who] };
        if (send(OWNERS[by]!, { schema: 'org-propose-v1', key, actor: BODIES[by], org, action })) proposals.push(proposalIdOf(OWNERS[by]!, key));
        break;
      }
      case 'vote': {
        // mostly a proposal the voter can vote on
        const mine = proposals.filter((id) => state.get('proposal', id)?.status === 'open' && state.get('org', state.get('proposal', id)!.org)?.members.some((m) => m.actor === BODIES[a.by]));
        const pool = mine.length > 0 ? mine : proposals;
        const q = pool[a.pick % Math.max(1, pool.length)];
        if (q !== undefined) send(OWNERS[a.by]!, { schema: 'org-vote-v1', key, actor: BODIES[a.by], proposal: q, vote: a.yes ? 'yes' : 'no' });
        break;
      }
      case 'join':
      case 'leave':
      case 'decline': {
        // mostly an organisation that invites the body (join, decline) or has it as a member (leave)
        // a join or decline mostly comes from an invited body
        const invited = BODIES.map((_, i) => i).filter((i) => state.orgIdsInviting(BODIES[i]!).length > 0);
        const by = a.t !== 'leave' && invited.length > 0 ? invited[a.by % invited.length]! : a.by;
        const own = a.t === 'leave' ? state.orgIdsOfMember(BODIES[by]!) : state.orgIdsInviting(BODIES[by]!);
        const org = own.length > 0 ? own[a.org % own.length] : pickOrg(a.org);
        if (org !== undefined) send(OWNERS[by]!, { schema: `org-${a.t}-v1`, key, actor: BODIES[by], org });
        break;
      }
      case 'give': {
        const org = pickOrg(a.org);
        if (org !== undefined) {
          send(OWNERS[a.by]!, { schema: 'command-v1', key, actor: BODIES[a.by], expiresTick: String(E + 10n), plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to: org, resource: RESOURCES[a.r], qty: String(a.q) }] }] });
        }
        break;
      }
      case 'tick':
        for (let i = 0; i < a.n; i++) step(tickFn(state, env));
        break;
      case 'veto': {
        // a head votes no on an open proposal of its organisation it has not voted on
        const open = proposals.filter((id) => {
          const q = state.get('proposal', id);
          const head = q === undefined ? null : (state.get('org', q.org)?.head ?? null);
          return q?.status === 'open' && head !== null && !Object.hasOwn(q.votes, head);
        });
        const q = open.length === 0 ? undefined : state.get('proposal', open[a.pick % open.length]!);
        const head = q === undefined ? null : (state.get('org', q.org)?.head ?? null);
        if (q === undefined || head === null) break;
        send(OWNERS[BODIES.indexOf(head as (typeof BODIES)[number])]!, { schema: 'org-vote-v1', key, actor: head, proposal: q.proposalId, vote: 'no' });
        break;
      }
      case 'recruit': {
        // the head admits a body, the admission runs at the next tick, the body joins
        const org = pickOrg(a.org);
        const row = org === undefined ? undefined : state.get('org', org);
        const head = row?.head ?? null;
        if (org === undefined || head === null) break;
        const h = BODIES.indexOf(head as (typeof BODIES)[number]);
        if (!send(OWNERS[h]!, { schema: 'org-propose-v1', key, actor: head, org, action: { kind: 'admit', actor: BODIES[a.who] } })) break;
        proposals.push(proposalIdOf(OWNERS[h]!, key));
        step(tickFn(state, env));
        send(OWNERS[a.who]!, { schema: 'org-join-v1', key: `${key}j`, actor: BODIES[a.who], org });
        break;
      }
    }
  }
  for (let i = 0; i < 20; i++) step(tickFn(state, env));
  return { state, heads };
}

const TERMINAL = new Set(['rejected', 'executed', 'failed']);

/** §11 after one commit. */
function check(before: WorldState, after: WorldState, commit: CommitBundle, seen: Set<string>): void {
  // the organisation phase conserves every resource
  for (const d of commit.deltas) {
    if (!d.cause.jobId.startsWith('sys/org/')) continue;
    seen.add('org-delta');
    const net = new Map<string, bigint>();
    for (const ch of d.changes) {
      if (ch.table !== 'balance') continue;
      const r = (ch.after ?? ch.before)!['resource'] as string;
      net.set(r, (net.get(r) ?? 0n) + BigInt(((ch.after as { qty?: string } | null)?.qty ?? '0')) - BigInt(((ch.before as { qty?: string } | null)?.qty ?? '0')));
    }
    for (const [r, n] of net) expect(n, `${d.cause.jobId} creates ${r}`).toBe(0n);
  }
  for (const l of after.rows('ledger')) {
    const total = after.rows('balance').filter((b) => b.resource === l.resource).reduce((a, b) => a + BigInt(b.qty), 0n);
    expect(total).toBe(BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear) - BigInt(l.sinks.build));
  }
  // proposals: open → passed | rejected, passed → executed | failed, terminal states stay
  for (const q of after.rows('proposal')) {
    const was = before.get('proposal', q.proposalId);
    if (was === undefined) continue;
    if (TERMINAL.has(was.status)) expect(q.status, q.proposalId).toBe(was.status);
    if (was.status === 'passed') expect(['passed', 'executed', 'failed']).toContain(q.status);
    if (q.status === 'executed' || q.status === 'failed') seen.add(`proposal:${q.status}`);
    if (q.status === 'rejected') seen.add(`rejected:${q.reason ?? ''}`);
  }
  for (const o of after.rows('org')) {
    expect(BigInt(o.members.length)).toBeLessThanOrEqual(ORG_MAX_MEMBERS);
    expect(o.head === null || o.members.some((m) => m.actor === o.head), `${o.orgId} head`).toBe(true);
    if (o.status === 'dissolved') seen.add('dissolved');
    if (o.members.length > 1) seen.add('several-members');
    // a dissolved organisation's treasury moves only by its contracts' pays
    if (before.get('org', o.orgId)?.status !== 'dissolved') continue;
    for (const d of commit.deltas) {
      const moves = d.changes.some((ch) => ch.table === 'balance' && (ch.key as string[])[0] === o.orgId);
      if (moves) expect(d.cause.jobId.startsWith('sys/contract/'), `${o.orgId} after dissolution by ${d.cause.jobId}`).toBe(true);
    }
  }
}

describe('phase3-rules-m2 §11: organisations in random histories', () => {
  it('property: no resource made or lost, proposals end once, members ≤ orgMaxMembers, head a member, dissolved treasuries closed', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 10, maxLength: 60 }), (actions) => {
        const { state } = drive(actions, tick, (b, a, c) => {
          check(b, a, c, seen);
        });
        state.assertIndexesConsistent();
      }),
      // a fixed sample (unless MW_FC_SEED is set) reaches every outcome the guard below asks for
      { seed: 1, ...fcParams(80) },
    );
    for (const outcome of ['org-delta', 'proposal:executed', 'proposal:failed', 'rejected:VOTED_DOWN', 'rejected:EXPIRED', 'dissolved', 'several-members']) expect([...seen].join(' '), outcome).toContain(outcome);
  });

  it('property (phase3-rules-m1b §7 pattern): the scheduled organisation phase gives the same history as the letter of §6', () => {
    let orgDeltas = 0;
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 10, maxLength: 60 }), (actions) => {
        const scheduled = drive(actions, tick, (_b, _a, commit) => {
          orgDeltas += commit.deltas.filter((d) => d.cause.jobId.startsWith('sys/org/')).length;
        });
        const naive = drive(actions, tickR13Naive, () => undefined);
        expect(scheduled.heads).toEqual(naive.heads);
      }),
      fcParams(60),
    );
    expect(orgDeltas).toBeGreaterThan(0);
  });
});

