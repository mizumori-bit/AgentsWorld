// phase3-rules-m1 §10, as properties of random histories of offers, acceptances, deliveries, revocations,
// withdrawals, delegated commands and ticks among four bodies of four principals, checked at every commit:
//  - the escrow of every contract holds, per resource, the sum of its lots; an ended contract's escrow is empty;
//  - the contract phase neither creates nor destroys resources (every contract delta conserves each resource,
//    and the ledger balances);
//  - the authority rows of delegations and the granted grant terms correspond one to one, with fromTick and
//    untilTick fixed by the term;
//  - a term reaches its final state once and keeps it.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { accept, contractIdOf, escrowIdOf, genesis, makeWorldEnv, testRegistry, tick, tickR12Naive } from '../src/index.ts';
import type { CommitBundle, ContractRow, WorldState } from '../src/index.ts';
import { G2_SEED, T_PARAMS, g2With } from './g2-helpers.ts';
import { fcParams } from './history.ts';

vi.setConfig({ testTimeout: 600_000 });

const BODIES = ['n/0/0', 'n/0/1', 'n/0/2', 'n/0/3'] as const;
const OWNERS = ['pA', 'pB', 'pC', 'pD'] as const;
const PARAMS = g2With(
  {
    principals: { pA: ['n/0/0'], pB: ['n/0/1'], pC: ['n/0/2'], pD: ['n/0/3'] },
    start: { coin: '8', grain: '4', toolsEvery: '2' },
    contract: { maxParties: '3', maxTerms: '6', maxTicks: '12', maxLivePerPrincipal: '3' },
  },
  T_PARAMS,
);
const RESOURCES = ['coin', 'grain', 'tools'] as const;

type TermSpec =
  | { k: 'deposit'; party: number; r: number; q: number }
  | { k: 'deliver'; party: number; r: number; q: number; within: number }
  | { k: 'pay'; to: number; r: number; q: number; after: number; on: number | null; brk: boolean }
  | { k: 'grant'; from: number; to: number; ops: readonly string[]; after: number; span: number };
type Action =
  | { t: 'offer'; by: number; others: number[]; acceptBy: number; terms: TermSpec[]; key: number }
  | { t: 'accept'; by: number; pick: number }
  | { t: 'fulfil' | 'revoke'; by: number; pick: number; term: number }
  | { t: 'withdraw'; by: number; pick: number }
  | { t: 'command'; as: number; actor: number; trade: boolean }
  | { t: 'tick'; n: number };

const termArb: fc.Arbitrary<TermSpec> = fc.oneof(
  fc.record({ k: fc.constant('deposit' as const), party: fc.nat(2), r: fc.nat(2), q: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ k: fc.constant('deliver' as const), party: fc.nat(2), r: fc.nat(2), q: fc.integer({ min: 1, max: 4 }), within: fc.integer({ min: 1, max: 5 }) }),
  fc.record({ k: fc.constant('pay' as const), to: fc.nat(2), r: fc.nat(2), q: fc.integer({ min: 1, max: 5 }), after: fc.nat(4), on: fc.option(fc.nat(5), { nil: null }), brk: fc.boolean() }),
  fc.record({
    k: fc.constant('grant' as const),
    from: fc.nat(2),
    to: fc.nat(2),
    ops: fc.constantFrom(['command'], ['cancel', 'command'], ['work'], ['cancel', 'work'], ['command', 'work']),
    after: fc.nat(3),
    span: fc.integer({ min: 1, max: 5 }),
  }),
);
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ t: fc.constant('offer' as const), by: fc.nat(3), others: fc.uniqueArray(fc.nat(3), { minLength: 1, maxLength: 2 }), acceptBy: fc.nat(6), terms: fc.array(termArb, { minLength: 1, maxLength: 5 }), key: fc.nat(30) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('accept' as const), by: fc.nat(3), pick: fc.nat(20) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constantFrom('fulfil' as const, 'revoke' as const), by: fc.nat(3), pick: fc.nat(20), term: fc.nat(5) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('withdraw' as const), by: fc.nat(3), pick: fc.nat(20) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('command' as const), as: fc.nat(3), actor: fc.nat(3), trade: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('tick' as const), n: fc.integer({ min: 1, max: 3 }) }) },
);

/** The contract-v1 body of an offer (terms may break the rules: acceptance then refuses it). */
function offerBody(a: Extract<Action, { t: 'offer' }>, E: bigint): object {
  const parties = [BODIES[a.by]!, ...a.others.filter((o) => o !== a.by).map((o) => BODIES[o]!)];
  const at = (i: number): string => parties[i % parties.length]!;
  const terms = a.terms.map((t) => {
    switch (t.k) {
      case 'deposit':
        return { kind: 'deposit', party: at(t.party), resource: RESOURCES[t.r], qty: String(t.q) };
      case 'deliver':
        return { kind: 'deliver', party: at(t.party), resource: RESOURCES[t.r], qty: String(t.q), within: String(t.within) };
      case 'pay':
        return {
          kind: 'pay',
          to: at(t.to),
          resource: RESOURCES[t.r],
          qty: String(t.q),
          after: t.on === null ? String(t.after) : '0',
          onDelivery: t.on === null || t.brk ? null : String(t.on),
          onBreach: t.on === null || !t.brk ? null : String(t.on),
        };
      case 'grant':
        return { kind: 'grant', from: at(t.from), to: at(t.to + 1), ops: t.ops, after: String(t.after), until: String(t.after + t.span) };
    }
  });
  return { schema: 'contract-v1', key: `k${String(a.key)}`, actor: BODIES[a.by], parties, acceptBy: String(E + BigInt(a.acceptBy)), terms };
}

const FINAL = new Set(['done', 'delivered', 'breached', 'void', 'paid', 'ended', 'revoked']);

/** The checks of §10 after one commit. */
function check(_before: WorldState, after: WorldState, commit: CommitBundle, finals: Map<string, string>): void {
  // contract deltas conserve every resource
  for (const d of commit.deltas) {
    if (!d.cause.jobId.startsWith('sys/contract/')) continue;
    const net = new Map<string, bigint>();
    for (const ch of d.changes) {
      if (ch.table !== 'balance') continue;
      const r = (ch.after ?? ch.before)!['resource'] as string;
      const delta = BigInt(((ch.after as { qty?: string } | null)?.qty ?? '0')) - BigInt(((ch.before as { qty?: string } | null)?.qty ?? '0'));
      net.set(r, (net.get(r) ?? 0n) + delta);
    }
    for (const [r, n] of net) expect(n, `${d.cause.jobId} creates ${r}`).toBe(0n);
  }
  // the ledger balances
  for (const r of ['coin', 'grain', 'ore', 'tools', 'wood']) {
    const l = after.get('ledger', r)!;
    const total = after.rows('balance').filter((b) => b.resource === r).reduce((a, b) => a + BigInt(b.qty), 0n);
    expect(total).toBe(BigInt(l.genesis) + BigInt(l.sources.craft) + BigInt(l.sources.harvest) - BigInt(l.sinks.craft) - BigInt(l.sinks.eat) - BigInt(l.sinks.wear) - BigInt(l.sinks.build));
  }
  const contracts = after.rows('contract');
  for (const c of contracts) {
    const escrow = escrowIdOf(c.contractId);
    const actor = after.get('actor', escrow);
    for (const r of ['coin', 'grain', 'ore', 'tools', 'wood']) {
      const held = BigInt(after.get('balance', [escrow, r])?.qty ?? '0');
      const lots = c.lots.filter((l) => l.resource === r).reduce((a, l) => a + BigInt(l.qty), 0n);
      expect(held, `${c.contractId} ${r}`).toBe(lots);
      if (c.status !== 'offered' && c.status !== 'active') expect(held).toBe(0n);
    }
    if (actor !== undefined) expect(actor.status).toBe(c.status === 'active' ? 'active' : 'closed');
    // terms reach a final state once
    c.termState.forEach((s, i) => {
      const key = `${c.contractId} ${String(i)}`;
      const was = finals.get(key);
      if (was !== undefined) expect(s, key).toBe(was);
      else if (FINAL.has(s)) finals.set(key, s);
    });
  }
  // delegation rows ↔ granted grant terms
  const granted = new Map<string, { c: ContractRow; i: number }>();
  for (const c of contracts) {
    c.termState.forEach((s, i) => {
      if (s === 'granted') granted.set(`${c.contractId} ${String(i)}`, { c, i });
    });
  }
  const rows = after.rows('authority').filter((a) => a.grant !== undefined && a.grant !== null);
  expect(rows.length).toBe(granted.size);
  for (const row of rows) {
    const g = granted.get(`${row.grant!.contract} ${row.grant!.term}`);
    expect(g, `${row.principalId} ${row.actorId}`).toBeDefined();
    const t = g!.c.terms[g!.i]!;
    if (t.kind !== 'grant') throw new Error('a granted term that is not a grant');
    expect(row.actorId).toBe(t.from);
    expect(row.principalId).toBe(after.get('muse', t.to)!.owner);
    expect(row.ops).toEqual(t.ops);
    expect(row.fromTick).toBe((BigInt(g!.c.activeTick!) + BigInt(t.after) + 1n).toString());
    expect(row.untilTick).toBe((BigInt(g!.c.activeTick!) + BigInt(t.until)).toString());
  }
}

type Tick = (state: WorldState, env: ReturnType<typeof makeWorldEnv>) => { state: WorldState; commit: CommitBundle };

/** Run a random history; `onCommit` sees every commit. Returns the final state and every log head. */
function drive(actions: readonly Action[], tickFn: Tick, onCommit: (before: WorldState, after: WorldState, commit: CommitBundle) => void): { state: WorldState; heads: string[] } {
  const env = makeWorldEnv(G2_SEED, PARAMS, testRegistry());
  let state = genesis(env).state;
  const heads: string[] = [];
  const offered: string[] = [];
  let keys = 0;
  const step = (next: { state: WorldState; commit: CommitBundle }): void => {
    onCommit(state, next.state, next.commit);
    state = next.state;
    heads.push(state.logHead);
  };
  const send = (as: string, body: object): void => {
    const r = accept(state, env, as, JSON.stringify(body));
    if (r.code === 'ACCEPTED') step(r);
  };
  for (const a of actions) {
    const E = BigInt(state.head().tick) + 1n;
    const pick = (n: number): string | undefined => offered[n % Math.max(1, offered.length)];
    switch (a.t) {
      case 'offer': {
        const body = offerBody(a, E) as { key: string };
        const r = accept(state, env, OWNERS[a.by]!, JSON.stringify(body));
        if (r.code === 'ACCEPTED') {
          offered.push(contractIdOf(OWNERS[a.by]!, body.key));
          step(r);
        }
        break;
      }
      case 'accept': {
        const id = pick(a.pick);
        if (id !== undefined) send(OWNERS[a.by]!, { schema: 'accept-v1', key: `a${String((keys += 1))}`, actor: BODIES[a.by], contract: id });
        break;
      }
      case 'fulfil':
      case 'revoke': {
        const id = pick(a.pick);
        if (id !== undefined) send(OWNERS[a.by]!, { schema: `${a.t}-v1`, key: `f${String((keys += 1))}`, actor: BODIES[a.by], contract: id, term: String(a.term) });
        break;
      }
      case 'withdraw': {
        const id = pick(a.pick);
        if (id !== undefined) send(OWNERS[a.by]!, { schema: 'withdraw-v1', key: `w${String((keys += 1))}`, actor: BODIES[a.by], contract: id });
        break;
      }
      case 'command': {
        // a labour plan (SAY twice), or one with a TRANSFER (which a "work" grant does not cover)
        const op = a.trade ? { kind: 'TRANSFER', to: BODIES[(a.actor + 1) % 4], resource: 'coin', qty: '1' } : { kind: 'SAY', textB64: 'aGk=' };
        const plan = [
          { after: '0', ops: [{ kind: 'SAY', textB64: 'aGk=' }] },
          { after: '2', ops: [op] },
        ];
        send(OWNERS[a.as]!, { schema: 'command-v1', key: `c${String((keys += 1))}`, actor: BODIES[a.actor], expiresTick: String(E + 20n), plan });
        break;
      }
      case 'tick':
        for (let i = 0; i < a.n; i++) step(tickFn(state, env));
        break;
    }
  }
  // run the clock past every deadline: everything ends
  for (let i = 0; i < 30; i++) step(tickFn(state, env));
  return { state, heads };
}

describe('phase3-rules-m1 §10 (r12: phase3-rules-m1b): contracts in random histories', () => {
  it('property: escrow = lots, no resource made or lost, grant rows ↔ granted terms, terms end once', () => {
    let activated = 0;
    let ended = 0;
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 10, maxLength: 50 }), (actions) => {
        const finals = new Map<string, string>();
        const { state } = drive(actions, tick, (before, after, commit) => {
          check(before, after, commit, finals);
        });
        for (const c of state.rows('contract')) {
          if (c.activeTick !== null) activated += 1;
          if (c.status === 'completed' || c.status === 'cancelled') ended += 1;
        }
        expect(state.liveContractIds()).toEqual([]);
        state.assertIndexesConsistent();
      }),
      fcParams(80),
    );
    // the generator reaches activations and ends (a guard on the generator)
    expect(activated).toBeGreaterThan(0);
    expect(ended).toBeGreaterThan(0);
  });

  it('property (phase3-rules-m1b §7): the scheduled contract phase gives the same history as the letter of §5.3', () => {
    let changed = 0;
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 10, maxLength: 60 }), (actions) => {
        const scheduled = drive(actions, tick, (_b, _a, commit) => {
          changed += commit.deltas.filter((d) => d.cause.jobId.startsWith('sys/contract/')).length;
        });
        const naive = drive(actions, tickR12Naive, () => undefined);
        expect(scheduled.heads).toEqual(naive.heads);
        scheduled.state.assertIndexesConsistent();
      }),
      fcParams(80),
    );
    expect(changed).toBeGreaterThan(0);
  });
});
