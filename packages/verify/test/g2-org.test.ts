// Verify re-runs the organisation phase (phase3-rules-m2 §6) and the acceptance of its envelopes (§5) with the
// rest of the commit, so a forged organisation delta or a forged decision is refused, while replay (which
// evaluates no rule) accepts it.
import { describe, expect, it, vi } from 'vitest';
import { orgIdOf, proposalIdOf, testRegistry } from '../../core/src/index.ts';
import type { WorldState } from '../../core/src/index.ts';
import { G2World, T_PARAMS, g2With } from '../../core/test/g2-helpers.ts';
import { indepC1 } from '../../core/test/helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit, LooseDelta } from './forge.ts';

vi.setConfig({ testTimeout: 600_000 });

const PARAMS = g2With({ principals: { pA: ['n/0/0'], pB: ['n/0/1'], pC: ['n/0/2'] }, start: { coin: '10', grain: '4', toolsEvery: '2' } }, T_PARAMS);
const A = 'n/0/0';
const B = 'n/0/1';
const C = 'n/0/2';
const ORG = orgIdOf('pA', 'o');

/** A world driven step by step, with the state after every commit. */
class Recorded {
  readonly w = new G2World(PARAMS);
  readonly states: WorldState[] = [this.w.state];
  accept(as: string, body: object): void {
    this.w.mustAccept(as, body);
    this.states.push(this.w.state);
  }
  tick(n = 1): void {
    for (let i = 0; i < n; i++) {
      this.w.tick();
      this.states.push(this.w.state);
    }
  }
  /** The organisation of pA's A (head charter), B a member, `coin` in its treasury. */
  static withOrg(coin: number): Recorded {
    const r = new Recorded();
    r.accept('pA', { schema: 'org-found-v1', key: 'o', actor: A, nameB64: 'R3VpbGQ=', charter: { decision: 'head', votingTicks: '10' } });
    r.tick();
    r.accept('pA', { schema: 'org-propose-v1', key: 'ad', actor: A, org: ORG, action: { kind: 'admit', actor: B } });
    r.tick();
    r.accept('pB', { schema: 'org-join-v1', key: 'jb', actor: B, org: ORG });
    if (coin > 0) {
      r.accept('pB', { schema: 'command-v1', key: 'give', actor: B, expiresTick: '90', plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to: ORG, resource: 'coin', qty: String(coin) }] }] });
      r.tick();
    }
    return r;
  }
  get last(): number {
    return this.w.commits.length - 1;
  }
  forged(index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> {
    const c = loose(this.w.commits[index]!);
    change(c);
    const f = forgeOn(this.states[index - 1]!, c);
    return historyOf({ commits: this.w.commits.slice(0, index), env: this.w.env }).put(asRecorded(f.commit));
  }
}

function expectRefused(result: VerifyResult, commitNo: number): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject({ commitNo: String(commitNo) });
}

const qtyIn = (s: WorldState, a: string, r: string): bigint => BigInt(s.get('balance', [a, r])?.qty ?? '0');
const balanceChange = (s: WorldState, a: string, r: string, by: bigint): LooseChange => ({
  table: 'balance',
  key: [a, r],
  before: s.get('balance', [a, r]) === undefined ? null : JSON.parse(JSON.stringify(s.get('balance', [a, r]))),
  after: { actorId: a, resource: r, qty: (qtyIn(s, a, r) + by).toString() },
});
const sortChanges = (d: LooseDelta): void => {
  d.changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : indepC1(a.key) > indepC1(b.key) ? 1 : 0));
};
/** A new organisation delta at the end of a tick commit: the treasury gives `qty` coin to `to`. */
function addOrgDelta(c: LooseCommit, before: WorldState, to: string, qty: bigint): void {
  const deltaSeq = (BigInt(before.get('counters', 'counters')!.deltaSeq) + BigInt(c.deltas.length) + 1n).toString();
  const delta: LooseDelta = {
    deltaSeq,
    tick: c.record.tickAfter,
    execIndex: c.record.executed.length.toString(),
    class: 'V',
    cause: { jobId: `sys/org/${ORG}`, orderId: null, stage: null },
    rules: c.record.rules,
    ops: [],
    changes: [balanceChange(before, ORG, 'coin', -qty), balanceChange(before, to, 'coin', qty)],
    rng: [],
  };
  sortChanges(delta);
  c.deltas.push(delta);
  const counters = c.record.control.find((ch) => ch.table === 'counters')!;
  (counters.after as { deltaSeq: string }).deltaSeq = deltaSeq;
}

describe('organisation forgeries (phase3-rules-m2 §5, §6)', () => {
  it('the honest history verifies', () => {
    const r = Recorded.withOrg(7);
    r.accept('pA', { schema: 'org-propose-v1', key: 'd', actor: A, org: ORG, action: { kind: 'dissolve' } });
    r.tick(2);
    expect(r.w.state.get('org', ORG)?.status).toBe('dissolved');
    expect(verify(historyOf(r.w), testRegistry())).toMatchObject({ ok: true });
  });

  it('a pay executed without a passed proposal (coin out of the treasury in a quiet tick)', () => {
    const r = Recorded.withOrg(7);
    r.tick(); // nothing happens to the organisation
    const index = r.last;
    expect(r.w.commits[index]!.deltas.some((d) => d.cause.jobId.startsWith('sys/org/'))).toBe(false);
    const h = r.forged(index, (c) => {
      addOrgDelta(c, r.states[index - 1]!, C, 3n);
    });
    expect(replay(h, { resume: true }).state.get('balance', [ORG, 'coin'])?.qty).toBe('4');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a proposal passed against the charter (a member’s proposal passed without the head’s yes)', () => {
    const r = Recorded.withOrg(0);
    const id = proposalIdOf('pB', 'p');
    r.accept('pB', { schema: 'org-propose-v1', key: 'p', actor: B, org: ORG, action: { kind: 'head', actor: B } });
    const index = r.last;
    expect(r.w.state.get('proposal', id)?.status).toBe('open');
    const h = r.forged(index, (c) => {
      const row = c.record.control.find((ch) => ch.table === 'proposal' && ch.key === id)!;
      Object.assign(row.after!, { status: 'passed', passedTick: (BigInt(c.record.tickAfter) + 1n).toString() });
    });
    expect(replay(h, { resume: true }).state.get('proposal', id)?.status).toBe('passed');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a wage paid with an insufficient treasury (the unpaid tick turned into a payment of what is left)', () => {
    const r = Recorded.withOrg(1);
    const t = BigInt(r.w.state.head().tick);
    r.accept('pA', { schema: 'org-propose-v1', key: 'w', actor: A, org: ORG, action: { kind: 'wage', to: C, resource: 'coin', qty: '2', everyTicks: '2', untilTick: (t + 9n).toString() } });
    r.tick(3); // executed at t + 1, first due at t + 3: unpaid (1 < 2)
    const index = r.last;
    expect(r.w.state.get('org', ORG)?.wages[0]?.nextTick).toBe((t + 5n).toString());
    expect(r.w.commits[index]!.deltas.some((d) => d.cause.jobId.startsWith('sys/org/'))).toBe(false);
    const h = r.forged(index, (c) => {
      addOrgDelta(c, r.states[index - 1]!, C, 1n);
    });
    expect(replay(h, { resume: true }).state.get('balance', [ORG, 'coin'])?.qty).toBe('0');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('an uneven dissolution split (7 coin as 5 + 2 instead of 4 + 3)', () => {
    const r = Recorded.withOrg(7);
    r.accept('pA', { schema: 'org-propose-v1', key: 'd', actor: A, org: ORG, action: { kind: 'dissolve' } });
    r.tick();
    const index = r.last;
    const before = r.states[index - 1]!;
    expect(r.w.state.get('org', ORG)?.status).toBe('dissolved');
    const h = r.forged(index, (c) => {
      const d = c.deltas.find((x) => x.cause.jobId === `sys/org/${ORG}`)!;
      const of = (a: string): LooseChange => d.changes.find((ch) => ch.table === 'balance' && indepC1(ch.key) === indepC1([a, 'coin']))!;
      (of(A).after as { qty: string }).qty = (qtyIn(before, A, 'coin') + 5n).toString();
      (of(B).after as { qty: string }).qty = (qtyIn(before, B, 'coin') + 2n).toString();
    });
    expect(replay(h, { resume: true }).state.get('balance', [A, 'coin'])?.qty).toBe((qtyIn(before, A, 'coin') + 5n).toString());
    expectRefused(verify(h, testRegistry()), index);
  });
});
