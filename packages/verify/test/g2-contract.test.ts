// Verify re-runs the contract phase (phase3-rules-m1 §5) with the rest of the tick, so a forged contract delta
// or a forged delegation row is refused, while replay (which evaluates no rule) accepts it.
import { describe, expect, it, vi } from 'vitest';
import { contractIdOf, escrowIdOf, testRegistry } from '../../core/src/index.ts';
import type { CommitBundle, WorldState } from '../../core/src/index.ts';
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
const pay = (to: string, resource: string, qty: string, after: string, onDelivery: string | null, onBreach: string | null): object => ({ kind: 'pay', to, resource, qty, after, onDelivery, onBreach });
const say = { kind: 'SAY', textB64: 'aGk=' };

/** Set every before-image of `commit` to the row `base` holds at that point (deltas first, then control), as replay checks them. */
function rebased(base: WorldState, commit: LooseCommit): LooseCommit {
  const draft = base.edit();
  const fix = (ch: LooseChange): void => {
    const now = draft.get(ch.table, ch.key);
    ch.before = now === undefined ? null : (JSON.parse(JSON.stringify(now)) as LooseChange['before']);
    if (ch.after === null) draft.delete(ch.table, ch.key);
    else draft.put(ch.table, ch.key, JSON.parse(JSON.stringify(ch.after)) as never);
  };
  for (const d of commit.deltas) d.changes.forEach(fix);
  commit.record.control.forEach(fix);
  return commit;
}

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
  /** The index of the last commit. */
  get last(): number {
    return this.w.commits.length - 1;
  }
  forged(index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> {
    const c = loose(this.w.commits[index]!);
    change(c);
    const f = forgeOn(this.states[index - 1]!, c);
    return historyOf({ commits: this.w.commits.slice(0, index), env: this.w.env }).put(asRecorded(f.commit));
  }
  /** This world's history, then another world's commit made consistent on top of it (roots, chain, commitNo). */
  spliced(template: CommitBundle): ReturnType<typeof historyOf> {
    const f = forgeOn(this.w.state, rebased(this.w.state, loose(template)));
    return historyOf({ commits: this.w.commits, env: this.w.env }).put(asRecorded(f.commit));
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
const contractDelta = (c: LooseCommit, id: string): LooseDelta => c.deltas.find((d) => d.cause.jobId === `sys/contract/${id}`)!;
const sortChanges = (d: LooseDelta): void => {
  d.changes.sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : indepC1(a.key) < indepC1(b.key) ? -1 : indepC1(a.key) > indepC1(b.key) ? 1 : 0));
};

describe('contract forgeries (phase3-rules-m1 §5)', () => {
  it('the honest history of every story below verifies', () => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'x');
    r.accept('pA', { schema: 'contract-v1', key: 'x', actor: A, parties: [A, B], acceptBy: '5', terms: [{ kind: 'deposit', party: A, resource: 'coin', qty: '5' }, { kind: 'pay', to: B, resource: 'coin', qty: '5', after: '0', onDelivery: null, onBreach: null }] });
    r.accept('pB', { schema: 'accept-v1', key: 'y', actor: B, contract: id });
    r.tick(2);
    expect(verify(historyOf(r.w), testRegistry())).toMatchObject({ ok: true });
  });

  it('a pay on delivery without the delivery (the breached term paid instead of void, the lot paid out)', () => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'l');
    // A deposits 5 coin that pay B only when B delivers 1 ore within 2 ticks; B never does
    r.accept('pA', {
      schema: 'contract-v1',
      key: 'l',
      actor: A,
      parties: [A, B],
      acceptBy: '5',
      terms: [
        { kind: 'deposit', party: A, resource: 'coin', qty: '5' },
        { kind: 'deliver', party: B, resource: 'ore', qty: '1', within: '2' },
        { kind: 'pay', to: B, resource: 'coin', qty: '5', after: '0', onDelivery: '1', onBreach: null },
      ],
    });
    r.accept('pB', { schema: 'accept-v1', key: 'm', actor: B, contract: id });
    r.tick(3); // T = 1 active, T = 3 breached: the lot goes back to A
    const index = r.last;
    const before = r.states[index - 1]!;
    expect(r.w.state.get('contract', id)).toMatchObject({ status: 'completed', reason: 'BREACHED', termState: ['done', 'breached', 'void'] });
    const h = r.forged(index, (c) => {
      const d = contractDelta(c, id);
      // pay B instead of refunding A
      d.changes = d.changes.filter((ch) => !(ch.table === 'balance' && indepC1(ch.key) === indepC1([A, 'coin'])));
      d.changes.push(balanceChange(before, B, 'coin', 5n));
      sortChanges(d);
      const row = c.record.control.find((ch) => ch.table === 'contract' && ch.key === id)!;
      (row.after as { termState: string[] }).termState = ['done', 'breached', 'paid'];
    });
    expect(replay(h, { resume: true }).state.get('balance', [B, 'coin'])?.qty).toBe('15');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a grant row outside its window (in force a tick early, ending later)', () => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'g');
    r.accept('pA', { schema: 'contract-v1', key: 'g', actor: A, parties: [A, B], acceptBy: '5', terms: [{ kind: 'grant', from: A, to: B, ops: ['command'], after: '1', until: '4' }] });
    r.accept('pB', { schema: 'accept-v1', key: 'h', actor: B, contract: id });
    r.tick(2); // T = 2: granted, from 3 until 5
    const index = r.last;
    expect(r.w.state.get('authority', ['pB', A])).toMatchObject({ fromTick: '3', untilTick: '5' });
    const h = r.forged(index, (c) => {
      const row = c.record.control.find((ch) => ch.table === 'authority' && indepC1(ch.key) === indepC1(['pB', A]))!;
      Object.assign(row.after!, { fromTick: '2', untilTick: '9' });
    });
    expect(replay(h, { resume: true }).state.get('authority', ['pB', A])).toMatchObject({ fromTick: '2', untilTick: '9' });
    expectRefused(verify(h, testRegistry()), index);
  });

  it('an activation with an unfunded deposit (the failed activation recorded as active, what B holds in escrow)', () => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'u');
    r.accept('pA', {
      schema: 'contract-v1',
      key: 'u',
      actor: A,
      parties: [A, B],
      acceptBy: '5',
      terms: [
        { kind: 'deposit', party: A, resource: 'coin', qty: '5' },
        { kind: 'deposit', party: B, resource: 'coin', qty: '11' },
        { kind: 'pay', to: A, resource: 'coin', qty: '11', after: '9', onDelivery: null, onBreach: null },
        { kind: 'pay', to: B, resource: 'coin', qty: '5', after: '9', onDelivery: null, onBreach: null },
      ],
    });
    r.accept('pB', { schema: 'accept-v1', key: 'v', actor: B, contract: id });
    r.tick(); // failed / INSUFFICIENT: no delta
    const index = r.last;
    const before = r.states[index - 1]!;
    expect(r.w.state.get('contract', id)).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT' });
    const escrow = escrowIdOf(id);
    const h = r.forged(index, (c) => {
      const delta: LooseDelta = {
        deltaSeq: (BigInt(before.get('counters', 'counters')!.deltaSeq) + 1n).toString(),
        tick: c.record.tickAfter,
        execIndex: c.record.executed.length.toString(),
        class: 'V',
        cause: { jobId: `sys/contract/${id}`, orderId: null, stage: null },
        rules: c.record.rules,
        ops: [],
        changes: [
          { table: 'actor', key: escrow, before: null, after: { actorId: escrow, capabilities: [], kind: 'escrow', status: 'active' } },
          balanceChange(before, A, 'coin', -5n),
          balanceChange(before, B, 'coin', -10n),
          { table: 'balance', key: [escrow, 'coin'], before: null, after: { actorId: escrow, resource: 'coin', qty: '15' } },
        ],
        rng: [],
      };
      sortChanges(delta);
      c.deltas.push(delta);
      const row = c.record.control.find((ch) => ch.table === 'contract' && ch.key === id)!;
      Object.assign(row.after!, { status: 'active', reason: null, endTick: null, activeTick: c.record.tickAfter, termState: ['done', 'done', 'open', 'open'] });
      const counters = c.record.control.find((ch) => ch.table === 'counters')!;
      (counters.after as { deltaSeq: string }).deltaSeq = delta.deltaSeq;
    });
    expect(replay(h, { resume: true }).state.get('actor', escrow)?.status).toBe('active');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a refund to the wrong party on a mutual cancellation', () => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'k');
    r.accept('pA', { schema: 'contract-v1', key: 'k', actor: A, parties: [A, B], acceptBy: '5', terms: [{ kind: 'deposit', party: A, resource: 'coin', qty: '5' }, { kind: 'pay', to: B, resource: 'coin', qty: '5', after: '9', onDelivery: null, onBreach: null }] });
    r.accept('pB', { schema: 'accept-v1', key: 'n', actor: B, contract: id });
    r.tick(); // active
    r.accept('pA', { schema: 'withdraw-v1', key: 'q1', actor: A, contract: id });
    r.accept('pB', { schema: 'withdraw-v1', key: 'q2', actor: B, contract: id });
    r.tick(); // cancelled: A gets its 5 coin back
    const index = r.last;
    const before = r.states[index - 1]!;
    expect(r.w.state.get('contract', id)).toMatchObject({ status: 'cancelled' });
    const h = r.forged(index, (c) => {
      const d = contractDelta(c, id);
      d.changes = d.changes.filter((ch) => !(ch.table === 'balance' && indepC1(ch.key) === indepC1([A, 'coin'])));
      d.changes.push(balanceChange(before, B, 'coin', 5n));
      sortChanges(d);
    });
    expect(replay(h, { resume: true }).state.get('balance', [B, 'coin'])?.qty).toBe('15');
    expectRefused(verify(h, testRegistry()), index);
  });
});

describe('r14 forgeries (phase3-rules-m1b)', () => {
  /** pA grants n/0/0 to pB's n/0/1 with `ops` from the next tick on, and pB accepts; then one tick. */
  const delegated = (ops: string[]): Recorded => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'g');
    r.accept('pA', { schema: 'contract-v1', key: 'g', actor: A, parties: [A, B], acceptBy: '5', terms: [{ kind: 'grant', from: A, to: B, ops, after: '0', until: '30' }] });
    r.accept('pB', { schema: 'accept-v1', key: 'h', actor: B, contract: id });
    r.tick(2); // granted at 1, in force from 2
    return r;
  };

  it('a trade op ordered under a "work" grant (§2): the acceptance a "command" grant would make, spliced in', () => {
    const order = { schema: 'command-v1', key: 'b1', actor: A, expiresTick: '60', plan: [{ after: '0', ops: [{ kind: 'TRANSFER', to: B, resource: 'coin', qty: '1' }] }] };
    const work = delegated(['work']);
    expect(work.w.accept('pB', order).code).toBe('NOT_AVAILABLE');
    const command = delegated(['command']);
    command.accept('pB', order);
    const h = work.spliced(command.w.commits.at(-1)!);
    expect(replay(h, { resume: true }).state.get('inbox', ['pB', 'b1'])).toBeDefined();
    expectRefused(verify(h, testRegistry()), work.last + 1);
  });

  it('an onBreach pay made although the delivery happened (§3): the collateral paid to the lender instead of returned', () => {
    const r = new Recorded();
    const id = contractIdOf('pA', 'cl');
    r.accept('pA', {
      schema: 'contract-v1',
      key: 'cl',
      actor: A,
      parties: [A, B],
      acceptBy: '5',
      terms: [
        { kind: 'deposit', party: B, resource: 'grain', qty: '3' },
        { kind: 'deliver', party: B, resource: 'coin', qty: '2', within: '3' },
        pay(A, 'coin', '2', '0', '1', null),
        pay(A, 'grain', '3', '0', null, '1'),
      ],
    });
    r.accept('pB', { schema: 'accept-v1', key: 'cm', actor: B, contract: id });
    r.tick(); // active
    r.accept('pB', { schema: 'fulfil-v1', key: 'cf', actor: B, contract: id, term: '1' });
    r.tick(); // delivered, the collateral void, the grain back to B, completed
    const index = r.last;
    const before = r.states[index - 1]!;
    expect(r.w.state.get('contract', id)).toMatchObject({ status: 'completed', termState: ['done', 'delivered', 'paid', 'void'] });
    const h = r.forged(index, (c) => {
      const d = contractDelta(c, id);
      d.changes = d.changes.filter((ch) => !(ch.table === 'balance' && indepC1(ch.key) === indepC1([B, 'grain'])));
      d.changes = d.changes.filter((ch) => !(ch.table === 'balance' && indepC1(ch.key) === indepC1([A, 'grain'])));
      d.changes.push(balanceChange(before, A, 'grain', 3n));
      sortChanges(d);
      const row = c.record.control.find((ch) => ch.table === 'contract' && ch.key === id)!;
      (row.after as { termState: string[] }).termState = ['done', 'delivered', 'paid', 'paid'];
    });
    expect(replay(h, { resume: true }).state.get('contract', id)?.termState).toEqual(['done', 'delivered', 'paid', 'paid']);
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a stage that ran after its revocation was accepted (§4): the stage of the history without the revocation, spliced in', () => {
    const plan = [
      { after: '0', ops: [say] },
      { after: '2', ops: [say] },
    ];
    const run = (revoke: boolean): Recorded => {
      const r = delegated(['command']);
      r.accept('pB', { schema: 'command-v1', key: 'b1', actor: A, expiresTick: '60', plan });
      r.tick(2); // stage 0 has run; stage 1 is due two ticks later
      if (revoke) r.accept('pA', { schema: 'revoke-v1', key: 'r1', actor: A, contract: contractIdOf('pA', 'g'), term: '0' });
      return r;
    };
    const revoked = run(true);
    const kept = run(false);
    // find the tick where the second stage runs (or fails)
    for (let i = 0; i < 4; i++) {
      revoked.tick();
      kept.tick();
      if (kept.w.outcome('pB', 'b1') === 'completed') break;
    }
    expect(revoked.w.outcome('pB', 'b1')).toBe('failed:NOT_AVAILABLE');
    expect(kept.w.outcome('pB', 'b1')).toBe('completed');
    // the revoked history up to the commit before that stage, then the kept history's stage commit
    const at = revoked.last;
    const h = historyOf({ commits: revoked.w.commits.slice(0, at), env: revoked.w.env }).put(asRecorded(forgeOn(revoked.states[at - 1]!, rebased(revoked.states[at - 1]!, loose(kept.w.commits.at(-1)!))).commit));
    expect(replay(h, { resume: true }).state.get('order', `o/${revoked.w.state.get('inbox', ['pB', 'b1'])!.acceptSeq}`)?.status).toBe('completed');
    expectRefused(verify(h, testRegistry()), at);
  });
});

