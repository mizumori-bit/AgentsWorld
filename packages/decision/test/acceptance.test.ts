// AC-18 and AC-19 at the pure layer: the decision router in front of the WDE core.
import { describe, expect, it, vi } from 'vitest';
import { applyCommit } from '../../core/src/index.ts';
import type { AdoptResult, CommitBundle } from '../../core/src/index.ts';
import { K1, K2, WORLD_ID, World, command, indepC1, paramsWith, snapshotOf, stage, transfer } from '../../core/test/helpers.ts';
import { ProviderRegistry, adoptionBody, buildAdoption, buildRequest, decide, ruleStub, swapStub, unavailableStub } from '../src/index.ts';
import type { CommandJson } from '../../core/test/helpers.ts';
import type { DecisionRequest, DecisionResult, Provider, RoutingPolicy } from '../src/index.ts';

/** "May A hand `qty` grain to B?" asked at the world's current tick. */
function mayTransfer(w: World, requestId: string, qty: string, over: Partial<Parameters<typeof buildRequest>[0]> = {}): DecisionRequest {
  return buildRequest({
    worldId: WORLD_ID,
    requestId,
    use: 'exec-condition',
    role: 'judge',
    subject: 'A',
    observedTick: w.tickNo,
    input: { question: 'may-transfer', actor: 'A', to: 'B', resource: 'grain', qty },
    allowedResultType: 'boolean',
    deadlineTick: (BigInt(w.tickNo) + 5n).toString(),
    ...over,
  });
}

function stubs(): { rule: Provider; swap: Provider; down: Provider; registry: ProviderRegistry; spies: Record<'rule' | 'swap' | 'down', ReturnType<typeof vi.spyOn>> } {
  const rule = ruleStub([{ value: true, evidenceRefs: ['ev/rule'] }]);
  const swap = swapStub([{ value: true, evidenceRefs: ['ev/swap'] }]);
  const down = unavailableStub();
  return {
    rule,
    swap,
    down,
    registry: new ProviderRegistry([rule, swap, down]),
    spies: { rule: vi.spyOn(rule, 'decide'), swap: vi.spyOn(swap, 'decide'), down: vi.spyOn(down, 'decide') },
  };
}

const via = (providerId: string): RoutingPolicy => ({ policyVersion: 'p1', routes: { 'exec-condition': [providerId] } });

/** Reject and assert that nothing was recorded. */
function expectNotAdopted(w: World, body: object | string, code: AdoptResult['code'], worldId: string = WORLD_ID): AdoptResult {
  const before = w.state;
  const snapshot = snapshotOf(before);
  const commits = w.commits.length;
  const result = w.adopt(body, worldId);
  expect(result.code).toBe(code);
  expect(w.state).toBe(before);
  expect(snapshotOf(w.state)).toBe(snapshot);
  expect(w.commits).toHaveLength(commits);
  return result;
}

describe('AC-18: one route, exchangeable by configuration; the WDE decides effects on its own', () => {
  it('the same request goes to exactly one provider, selected by the policy', () => {
    const { registry, spies } = stubs();
    const w = new World();
    const request = mayTransfer(w, 'q1', '3');
    const calls = (): number[] => [spies.rule.mock.calls.length, spies.swap.mock.calls.length, spies.down.mock.calls.length];

    const viaRule = decide(request, registry, via('stub/rule'));
    expect(calls()).toEqual([1, 0, 0]);
    const viaSwap = decide(request, registry, via('stub/swap'));
    expect(calls()).toEqual([1, 1, 0]);
    const viaDown = decide(request, registry, via('stub/down'));
    expect(calls()).toEqual([1, 1, 1]);

    expect(viaRule).toMatchObject({ providerId: 'stub/rule', status: 'resolved', value: true, evidenceRefs: ['ev/rule'] });
    expect(viaSwap).toMatchObject({ providerId: 'stub/swap', status: 'resolved', value: true, evidenceRefs: ['ev/swap'] });
    expect(viaDown).toMatchObject({ providerId: 'stub/down', status: 'unavailable', value: null });
    // same contract: everything except the attribution and the evidence is identical
    const contract = ({ providerId: _p, evidenceRefs: _e, ...rest }: DecisionResult): object => rest;
    expect(contract(viaSwap)).toEqual(contract(viaRule));
    // the down provider is not silently replaced by another one
    expect(spies.rule).toHaveBeenCalledTimes(1);
    expect(spies.swap).toHaveBeenCalledTimes(1);
  });

  it('either stub\'s answer is adoptable; the unavailable one is not', () => {
    const { registry } = stubs();
    const w = new World();
    const r1 = mayTransfer(w, 'q1', '3');
    expect(w.adopt(adoptionBody(r1, decide(r1, registry, via('stub/rule')))).code).toBe('ADOPTED');
    const r2 = mayTransfer(w, 'q2', '3');
    expect(w.adopt(adoptionBody(r2, decide(r2, registry, via('stub/swap')))).code).toBe('ADOPTED');
    const r3 = mayTransfer(w, 'q3', '3');
    expectNotAdopted(w, adoptionBody(r3, decide(r3, registry, via('stub/down'))), 'NOT_ADOPTABLE');
    const r4 = mayTransfer(w, 'q4', '3');
    expectNotAdopted(w, adoptionBody(r4, decide(r4, registry, { policyVersion: 'p1', routes: { 'exec-condition': [] } })), 'NOT_ADOPTABLE'); // unsupported
    expect(w.state.rows('decision')).toMatchObject([
      { requestId: 'q1', providerId: 'stub/rule', value: true, policyVersion: 'p1', evidenceRefs: ['ev/rule'] },
      { requestId: 'q2', providerId: 'stub/swap', value: true, policyVersion: 'p1', evidenceRefs: ['ev/swap'] },
    ]);
  });

  it('a positive decision does not carry an effect past insufficient funds: the WDE rejects, zero deltas', () => {
    const { registry } = stubs();
    const w = new World();
    const request = mayTransfer(w, 'q-big', '50');
    const result = decide(request, registry, via('stub/rule'));
    expect(result).toMatchObject({ status: 'resolved', value: true }); // "yes, hand over 50"
    expect(w.adopt(buildAdoption(request, result)).code).toBe('ADOPTED');

    w.mustAccept('pA', command('big', 'A', 9, stage(0, transfer('B', 50)))); // A owns 10
    const stateRoot = w.state.stateRoot;
    const [c] = w.tick();
    expect(c!.record.executed).toEqual([{ jobId: 'j/1/0', outcome: 'failed', reason: 'INSUFFICIENT', deltaSeq: null }]);
    expect(c!.deltas).toEqual([]);
    expect(c!.record.deltas).toEqual([]);
    expect(w.abg()).toBe('10/0/0');
    expect(w.state.stateRoot).toBe(stateRoot);
    expect(w.order('o/1')).toMatchObject({ status: 'failed', reason: 'INSUFFICIENT', deltaSeqs: [] });
    expect(w.state.head().lastDelta).toBe('0');
  });

  it('a positive decision does not carry an effect past missing machine authority: rejected before acceptance', () => {
    const { registry } = stubs();
    const w = new World();
    const request = mayTransfer(w, 'q-auth', '3');
    expect(w.adopt(buildAdoption(request, decide(request, registry, via('stub/swap')))).code).toBe('ADOPTED');
    const before = w.state;
    const commits = w.commits.length;
    // pB has no authority over A, whatever was decided
    const rejected = w.accept('pB', command('take', 'A', 9, stage(0, transfer('B', 3))));
    expect(rejected.code).toBe('NOT_AVAILABLE');
    expect(w.state).toBe(before);
    expect(w.commits).toHaveLength(commits);
    w.tick(2);
    expect(w.abg()).toBe('10/0/0');
    expect(w.state.head()).toMatchObject({ lastAccept: '0', lastDelta: '0' });
  });

  /**
   * A small "pilot": before each command it asks the router whether the transfer is allowed and
   * hands a resolved answer to the WDE's adoption port. The command itself is submitted regardless —
   * the WDE validates it on its own.
   */
  function pilotRun(registry: ProviderRegistry | null, policy: RoutingPolicy): { w: World; asked: number } {
    const w = new World();
    let asked = 0;
    const submit = (as: string, cmd: CommandJson): void => {
      if (registry !== null) {
        const first = cmd.plan[0]!.ops[0]!;
        const request = mayTransfer(w, `q-${cmd.key}`, first.kind === 'TRANSFER' ? first.qty : '0');
        asked += 1;
        w.adopt(adoptionBody(request, decide(request, registry, policy))); // ADOPTED or NOT_ADOPTABLE — the pilot does not care
      }
      w.mustAccept(as, cmd);
    };
    submit('pA', K1);
    submit('pA', K2);
    w.tick(6);
    return { w, asked };
  }

  it('with every provider removed, the §7 baseline is byte-identical to the control run', () => {
    const control = pilotRun(null, via('stub/rule')); // no router at all
    const empty = pilotRun(new ProviderRegistry(), via('stub/rule')); // a router with nothing registered
    expect(empty.asked).toBe(2);
    expect(empty.w.commits.map((c) => indepC1(c))).toEqual(control.w.commits.map((c) => indepC1(c)));
    expect(empty.w.commits.map((c) => c.hash)).toEqual(control.w.commits.map((c) => c.hash));
    expect(indepC1(empty.w.state.dump())).toBe(indepC1(control.w.state.dump()));
    expect(empty.w.state.head()).toEqual(control.w.state.head());
    expect(control.w.abg()).toBe('5/3/2');
    // the same holds when the only route is a provider that is down
    const down = pilotRun(new ProviderRegistry([unavailableStub()]), via('stub/down'));
    expect(down.w.commits.map((c) => c.hash)).toEqual(control.w.commits.map((c) => c.hash));
  });

  it('with a provider present, decisions are recorded but ticks, pc and effects equal the control run', () => {
    const control = pilotRun(null, via('stub/rule'));
    for (const policy of [via('stub/rule'), via('stub/swap')]) {
      const { registry } = stubs();
      const routed = pilotRun(registry, policy);
      const kinds = (commits: readonly CommitBundle[]): string[] => commits.map((c) => c.record.kind);
      expect(kinds(routed.w.commits)).toEqual(['genesis', 'decision', 'accept', 'decision', 'accept', 'tick', 'tick', 'tick', 'tick', 'tick', 'tick']);
      // drop the decision commits: what remains matches the control run in everything the world does
      const worldCommits = routed.w.commits.filter((c) => c.record.kind !== 'decision');
      expect(worldCommits).toHaveLength(control.w.commits.length);
      worldCommits.forEach((c, i) => {
        const ref = control.w.commits[i]!;
        expect(c.record.stateRoot).toBe(ref.record.stateRoot);
        expect(c.record.executed).toEqual(ref.record.executed);
        expect(c.record.tickAfter).toBe(ref.record.tickAfter);
        expect(c.record.cutoff).toBe(ref.record.cutoff);
        expect(indepC1(c.deltas)).toBe(indepC1(ref.deltas));
        expect(indepC1(c.record.input)).toBe(indepC1(ref.record.input));
      });
      expect(indepC1(routed.w.state.dump().state)).toBe(indepC1(control.w.state.dump().state));
      for (const table of ['authority', 'clock', 'counters', 'inbox', 'job', 'order', 'rules'] as const) {
        expect(routed.w.state.tableHash(table)).toBe(control.w.state.tableHash(table));
      }
      expect(routed.w.order('o/1')).toEqual(control.w.order('o/1'));
      expect(routed.w.order('o/2')).toEqual(control.w.order('o/2')); // "allowed" by the stub, still INSUFFICIENT
      expect(routed.w.state.rows('decision')).toHaveLength(2);
    }
  });
});

describe('AC-19: misdelivered, late and repeated answers are not adopted', () => {
  it('a late answer (t + 1 > deadlineTick) → EXPIRED', () => {
    const { registry } = stubs();
    const w = new World();
    const request = mayTransfer(w, 'q1', '3', { deadlineTick: '2' });
    const result = decide(request, registry, via('stub/rule'));
    w.tick(2); // the answer arrives when t = 2
    expectNotAdopted(w, adoptionBody(request, result), 'EXPIRED');
    // the same answer delivered in time (t = 1) would have been adopted
    const inTime = new World();
    inTime.tick(1);
    expect(inTime.adopt(adoptionBody(request, result)).code).toBe('ADOPTED');
  });

  it('a duplicate requestId → DUPLICATE; the decision is applied exactly once', () => {
    const { registry, spies } = stubs();
    const w = new World();
    const request = mayTransfer(w, 'q1', '3');
    const first = decide(request, registry, via('stub/rule'));
    expect(w.adopt(adoptionBody(request, first)).code).toBe('ADOPTED');
    const row = w.state.get('decision', 'q1');
    // the same delivery again, a re-asked answer from another provider, and a contradicting answer
    expectNotAdopted(w, adoptionBody(request, first), 'DUPLICATE');
    expectNotAdopted(w, adoptionBody(request, decide(request, registry, via('stub/swap'))), 'DUPLICATE');
    expectNotAdopted(w, adoptionBody(request, { ...first, value: false }), 'DUPLICATE');
    w.tick(3);
    expectNotAdopted(w, adoptionBody(request, first), 'DUPLICATE');
    expect(w.state.get('decision', 'q1')).toEqual(row);
    expect(w.state.rows('decision')).toHaveLength(1);
    expect(w.commits.filter((c) => c.record.kind === 'decision')).toHaveLength(1);
    expect(spies.rule).toHaveBeenCalledTimes(1);
  });

  it('an answer for another world → NOT_AVAILABLE', () => {
    const { registry } = stubs();
    const w = new World();
    const foreign = mayTransfer(w, 'q1', '3', { worldId: 'w-other' });
    const result = decide(foreign, registry, via('stub/rule'));
    expect(result.worldId).toBe('w-other');
    expectNotAdopted(w, adoptionBody(foreign, result), 'NOT_AVAILABLE'); // delivered to w-test
    // this world's request paired with the other world's answer, and the reverse
    const own = mayTransfer(w, 'q1', '3');
    expectNotAdopted(w, adoptionBody(own, result), 'NOT_AVAILABLE');
    expectNotAdopted(w, adoptionBody(foreign, decide(own, registry, via('stub/rule'))), 'NOT_AVAILABLE');
    // the right envelope delivered to the wrong world's port
    const ok = adoptionBody(own, decide(own, registry, via('stub/rule')));
    expectNotAdopted(w, ok, 'NOT_AVAILABLE', 'w-other');
    expect(w.adopt(ok).code).toBe('ADOPTED');
  });

  it('mismatched correlation → DECISION_MISMATCH', () => {
    const { registry } = stubs();
    const w = new World();
    w.tick();
    const q1 = mayTransfer(w, 'q1', '3');
    const q2 = mayTransfer(w, 'q2', '3');
    const q1Other = mayTransfer(w, 'q1', '50'); // same id, different question
    const a1 = decide(q1, registry, via('stub/rule'));
    const a2 = decide(q2, registry, via('stub/rule'));
    const aOther = decide(q1Other, registry, via('stub/rule'));
    expectNotAdopted(w, adoptionBody(q1, a2), 'DECISION_MISMATCH'); // answer to another request
    expectNotAdopted(w, adoptionBody(q1, aOther), 'DECISION_MISMATCH'); // answer to another input (digest differs)
    expectNotAdopted(w, adoptionBody({ ...q1, input: q1Other.input }, a1), 'DECISION_MISMATCH'); // question swapped under the digest
    expectNotAdopted(w, adoptionBody(q1, { ...a1, inputDigest: aOther.inputDigest }), 'DECISION_MISMATCH');
    expectNotAdopted(w, adoptionBody(q1, { ...a1, resultType: 'choice', value: 'yes' }), 'DECISION_MISMATCH'); // not the allowed result type
    expectNotAdopted(w, adoptionBody({ ...q1, observedTick: '2' }, a1), 'DECISION_MISMATCH'); // claims to have observed the future
    expect(w.state.size('decision')).toBe(0);
    expect(w.adopt(adoptionBody(q1, a1)).code).toBe('ADOPTED');
  });

  it('refusals reveal nothing about hidden state: two worlds that look the same to the caller answer the same', () => {
    // The worlds differ only in things the decision caller cannot see: B's balance and a pending order of pB.
    const plain = new World(paramsWith({ balances: { B: '0' } }));
    const secret = new World(paramsWith({ balances: { B: '77' } }));
    secret.mustAccept('pB', command('hidden', 'B', 30, stage(0, transfer('G', 5)), stage(3, transfer('G', 5))));
    const { registry } = stubs();
    const attempt = (w: World): unknown[] => {
      const out: unknown[] = [];
      const push = (r: AdoptResult): void => void out.push('detail' in r ? { code: r.code, detail: r.detail } : { code: r.code });
      const q1 = mayTransfer(w, 'q1', '3', { deadlineTick: '1' });
      const a1 = decide(q1, registry, via('stub/rule'));
      push(w.adopt(adoptionBody(q1, a1))); // ADOPTED
      push(w.adopt(adoptionBody(q1, a1))); // DUPLICATE
      const q2 = mayTransfer(w, 'q2', '3');
      push(w.adopt(adoptionBody(q2, decide(mayTransfer(w, 'q9', '3'), registry, via('stub/rule'))))); // DECISION_MISMATCH
      push(w.adopt(adoptionBody(q2, decide(q2, registry, via('stub/down'))))); // NOT_ADOPTABLE
      push(w.adopt(adoptionBody(q2, decide(q2, registry, via('stub/rule'))), 'w-other')); // NOT_AVAILABLE
      push(w.adopt('{"schema":"decision-adoption-v1"}')); // INVALID_DECLARATION
      w.tick(2);
      const late = mayTransfer(w, 'q3', '3', { observedTick: '0', deadlineTick: '2' });
      push(w.adopt(adoptionBody(late, decide(late, registry, via('stub/rule'))))); // EXPIRED
      return out;
    };
    const a = attempt(plain);
    const b = attempt(secret);
    expect(a.map((r) => (r as { code: string }).code)).toEqual(['ADOPTED', 'DUPLICATE', 'DECISION_MISMATCH', 'NOT_ADOPTABLE', 'NOT_AVAILABLE', 'INVALID_DECLARATION', 'EXPIRED']);
    expect(b).toEqual(a); // same codes, same details
    expect(secret.abg()).not.toBe(plain.abg()); // the worlds really did differ
  });

  it('with the stubs taken away, the recorded history replays to the same state without any provider', () => {
    const { registry, spies } = stubs();
    const w = new World();
    w.mustAccept('pA', K1);
    const q1 = mayTransfer(w, 'q1', '3');
    w.adopt(adoptionBody(q1, decide(q1, registry, via('stub/rule'))));
    w.tick(5);
    const q2 = mayTransfer(w, 'q2', '2');
    w.adopt(adoptionBody(q2, decide(q2, registry, via('stub/swap'))));
    w.tick();
    // take every provider away
    for (const id of ['stub/rule', 'stub/swap', 'stub/down']) registry.unregister(id);
    Object.values(spies).forEach((s) => s.mockClear());
    let replayed = w.genesisState;
    for (const c of w.commits.slice(1)) replayed = applyCommit(replayed, JSON.parse(JSON.stringify(c)));
    expect(replayed.head()).toEqual(w.state.head());
    expect(replayed.rows('decision')).toEqual(w.state.rows('decision'));
    for (const s of Object.values(spies)) expect(s).not.toHaveBeenCalled();
  });
});
