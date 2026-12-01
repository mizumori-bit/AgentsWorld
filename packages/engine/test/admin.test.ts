// Admin transitions of profile §11 through the durable commit path:
// switchRules and adoptDecision, and the decide-then-adopt helper.
import { describe, expect, it } from 'vitest';
import { RULES_R2V2_DIGEST, RULES_R2_DIGEST, defaultRegistry, testRegistry } from '@mw/core';
import { ProviderRegistry, adoptionBody, buildRequest, ruleStub, unavailableStub } from '@mw/decision';
import type { Provider } from '@mw/decision';
import { openReader } from '@mw/store-sqlite';
import { faultyDriver } from '../../store-sqlite/test/faulty-driver.ts';
import { FakeClock, WorldEngine, callPort, decideAndAdopt, submitViaPort } from '../src/index.ts';
import type { DecisionQuestion } from '../src/index.ts';
import { K1_TEXT, K2_TEXT, WORLD, initG1, onCleanup, openEngine, req, transferCommand } from './helpers.ts';

const POLICY = { policyVersion: 'pol/1' };
const question = (requestId: string, deadlineTick = '50'): DecisionQuestion => ({
  requestId,
  use: 'exec-condition',
  role: 'referee',
  subject: 'A',
  input: { claim: 'may-transfer', to: 'B', qty: '8' },
  allowedResultType: 'boolean',
  deadlineTick,
});

/** A provider that counts how often it is asked. */
function counting(inner: Provider): { provider: Provider; calls: () => number } {
  let calls = 0;
  return {
    provider: {
      descriptor: inner.descriptor,
      decide: (request) => {
        calls += 1;
        return inner.decide(request);
      },
    },
    calls: () => calls,
  };
}

describe('switchRules through the engine (profile §11.1)', () => {
  it('switches at a quiescent point with one durable `rules` commit, and the new bundle interprets what follows', () => {
    const dir = initG1();
    let engine = WorldEngine.open(dir, { fault: null, registry: testRegistry() });
    onCleanup(() => engine.close());
    expect(engine.switchRules('nope')).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
    expect(engine.switchRules('a'.repeat(64))).toMatchObject({ code: 'UNSUPPORTED_VERSION', retryable: false });
    expect(engine.switchRules(RULES_R2_DIGEST)).toMatchObject({ code: 'NO_CHANGE', retryable: false });
    engine.accept(req('pA', K1_TEXT));
    expect(engine.switchRules(RULES_R2V2_DIGEST)).toMatchObject({ code: 'NOT_QUIESCENT', retryable: false });
    expect(engine.head()).toMatchObject({ commitNo: '1', rules: RULES_R2_DIGEST }); // rejections record nothing
    engine.step(5); // k1 completes at tick 5
    const before = engine.head();

    expect(engine.switchRules(RULES_R2V2_DIGEST)).toEqual({
      code: 'RULES_SWITCHED',
      retryable: false,
      head: { ...before, commitNo: '7', rules: RULES_R2V2_DIGEST, controlRoot: engine.head().controlRoot, logHead: engine.head().logHead },
    });
    expect(engine.head()).toMatchObject({ tick: '5', lastAccept: '1', lastDelta: '2', stateRoot: before.stateRoot });
    // durable: the commit is in the log, and the world reopens under the new bundle
    engine.close();
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    expect(reader.readCommits(7n, 7n)[0]).toMatchObject({
      record: { kind: 'rules', input: { rules: RULES_R2V2_DIGEST }, tickBefore: '5', tickAfter: '5', deltas: [] },
    });
    engine = WorldEngine.open(dir, { fault: null, registry: testRegistry() });
    expect(engine.accept(req('pA', transferCommand('after', 'A', 'B', 1, 20)))).toMatchObject({ code: 'ACCEPTED' });
    engine.tick();
    expect(reader.readCommits(9n, 9n)[0]).toMatchObject({ record: { kind: 'tick', rules: RULES_R2V2_DIGEST } });
    expect(reader.withReadSnapshot((v) => v.get('balance', ['B', 'grain']))).toMatchObject({ qty: '4' });
    engine.close();
    // an engine that lacks the bundle now in force refuses the world instead of guessing
    expect(() => WorldEngine.open(dir, { fault: null, registry: defaultRegistry() })).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_VERSION' }),
    );
  });

  it('a failed commit of the switch leaves the old bundle in force', () => {
    let fail = false;
    const engine = openEngine(initG1(), { registry: testRegistry(), driver: faultyDriver({ onCommit: () => (fail ? 'before' : null) }) });
    fail = true;
    expect(engine.switchRules(RULES_R2V2_DIGEST)).toEqual({ code: 'UNAVAILABLE', retryable: true });
    expect(engine.head()).toMatchObject({ commitNo: '0', rules: RULES_R2_DIGEST });
    fail = false;
    expect(engine.switchRules(RULES_R2V2_DIGEST)).toMatchObject({ code: 'RULES_SWITCHED', head: { commitNo: '1' } });
  });
});

describe('adoptDecision through the engine (profile §11.2, architecture §6)', () => {
  it('records a resolved decision once; the world it belongs to is the engine\'s own', () => {
    const dir = initG1();
    const engine = openEngine(dir);
    const providers = new ProviderRegistry([ruleStub([{ value: true, evidenceRefs: ['ev/1'] }])]);
    const before = engine.head();

    const first = decideAndAdopt(engine, question('rq/1'), providers, POLICY);
    expect(first.result).toMatchObject({ status: 'resolved', value: true, providerId: 'stub/rule', worldId: WORLD });
    expect(first.adoption).toMatchObject({ code: 'ADOPTED', retryable: false, head: { commitNo: '1', tick: '0' } });
    // nothing but the decision table changed: no tick, no state row, no delta, no acceptSeq
    expect(engine.head()).toMatchObject({ tick: '0', lastAccept: '0', lastDelta: '0', stateRoot: before.stateRoot });
    const reader = openReader(dir);
    onCleanup(() => reader.close());
    expect(reader.readCommits(1n, 1n)[0]).toMatchObject({ record: { kind: 'decision', input: { principalId: 'sys/router' } } });
    expect(reader.withReadSnapshot((v) => v.get('decision', 'rq/1'))).toMatchObject({
      requestId: 'rq/1',
      value: true,
      providerId: 'stub/rule',
      policyVersion: 'pol/1',
      adoptedAtTick: '0',
    });

    // the same answer delivered again is not applied twice
    expect(engine.adoptDecision(adoptionBody(first.request, first.result))).toMatchObject({ code: 'DUPLICATE', retryable: false });
    // an envelope made for another world is refused, whatever it says about itself
    const foreign = buildRequest({ ...question('rq/2'), worldId: 'w-other', observedTick: '0' });
    const foreignResult = { ...first.result, worldId: 'w-other', requestId: 'rq/2' };
    expect(engine.adoptDecision(adoptionBody(foreign, foreignResult))).toMatchObject({ code: 'NOT_AVAILABLE', retryable: false });
    // correlation and deadline
    const mismatched = { ...first.result, requestId: 'rq/3', inputDigest: 'f'.repeat(64) };
    const r3 = buildRequest({ ...question('rq/3'), worldId: WORLD, observedTick: '0' });
    expect(engine.adoptDecision(adoptionBody(r3, mismatched))).toMatchObject({ code: 'DECISION_MISMATCH' });
    const late = buildRequest({ ...question('rq/4', '0'), worldId: WORLD, observedTick: '0' });
    expect(engine.adoptDecision(adoptionBody(late, { ...first.result, requestId: 'rq/4' }))).toMatchObject({ code: 'EXPIRED' });
    expect(engine.adoptDecision('{"schema":"decision-adoption-v1"}')).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(engine.adoptDecision(42 as never)).toMatchObject({ code: 'INVALID_DECLARATION' });
    expect(engine.head().commitNo).toBe('1'); // only the one adoption was recorded
    // survives a restart
    engine.close();
    const reopened = openEngine(dir);
    expect(reopened.adoptDecision(adoptionBody(first.request, first.result))).toMatchObject({ code: 'DUPLICATE' });
  });

  it('an unresolved answer records nothing, and exactly one provider is asked', () => {
    const engine = openEngine(initG1());
    const rule = counting(ruleStub([{ when: { subject: 'nobody' }, value: true }])); // will abstain for subject A
    const down = counting(unavailableStub());
    const abstained = decideAndAdopt(engine, question('rq/1'), new ProviderRegistry([rule.provider, down.provider]), POLICY);
    expect(abstained).toMatchObject({ result: { status: 'abstained', value: null, providerId: 'stub/rule' }, adoption: null });
    expect([rule.calls(), down.calls()]).toEqual([1, 0]); // no fan-out, no fallback to the next provider
    const unavailable = decideAndAdopt(engine, question('rq/1'), new ProviderRegistry([down.provider]), POLICY);
    expect(unavailable).toMatchObject({ result: { status: 'unavailable' }, adoption: null });
    const nobody = decideAndAdopt(engine, question('rq/1'), new ProviderRegistry([]), POLICY);
    expect(nobody).toMatchObject({ result: { status: 'unsupported', providerId: 'sys/router' }, adoption: null });
    expect(engine.head().commitNo).toBe('0');
  });

  it('a positive decision does not make an effect happen: the command is still judged against the state', () => {
    const engine = openEngine(initG1());
    const providers = new ProviderRegistry([ruleStub([{ value: true }])]);
    expect(decideAndAdopt(engine, question('rq/ok'), providers, POLICY).adoption).toMatchObject({ code: 'ADOPTED' });
    // "A may send 8 to B" was decided — A still has to hold 8 after k1 took 3
    engine.accept(req('pA', K1_TEXT));
    engine.accept(req('pA', K2_TEXT));
    engine.tick();
    expect(engine.accept(req('pA', K2_TEXT))).toMatchObject({
      code: 'DUPLICATE',
      receipt: { status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' },
    });
    expect(engine.head()).toMatchObject({ lastDelta: '1' });
  });

  it('ticks never call a provider, with or without one configured', async () => {
    const clock = new FakeClock();
    const engine = openEngine(initG1(), { clock });
    const rule = counting(ruleStub([{ value: true }]));
    const providers = new ProviderRegistry([rule.provider]);
    decideAndAdopt(engine, question('rq/1'), providers, POLICY);
    expect(rule.calls()).toBe(1);
    engine.accept(req('pA', K1_TEXT));
    await engine.run({ intervalMs: 1000, port: false });
    clock.advance(10_000);
    expect(engine.head().tick).toBe('10');
    expect(rule.calls()).toBe(1); // ten ticks, a stage executed, a scheduled stage executed: nobody was asked anything
  });

  it('is not reachable through submit or the request port', async () => {
    const dir = initG1();
    const engine = openEngine(dir, { clock: new FakeClock(), registry: testRegistry() });
    const providers = new ProviderRegistry([ruleStub([{ value: true }])]);
    const request = buildRequest({ ...question('rq/1'), worldId: WORLD, observedTick: '0' });
    const body = adoptionBody(request, { ...decideAndAdopt(engine, question('rq/0'), providers, POLICY).result, requestId: 'rq/1' });
    const before = engine.head();
    // the principal-facing entrance knows command-v1 and cancel-v2 only
    for (const principal of ['pA', 'sys/router']) {
      expect(engine.accept(req(principal, body))).toMatchObject({ code: 'INVALID_DECLARATION' });
    }
    expect(engine.accept(req('pA', `{"schema":"rules-switch-v1","rules":"${RULES_R2V2_DIGEST}"}`))).toMatchObject({ code: 'INVALID_DECLARATION' });
    await engine.run({ intervalMs: 1000 });
    expect(await submitViaPort(dir, req('sys/router', body))).toMatchObject({ code: 'INVALID_DECLARATION' });
    const malformed = { code: 'INVALID_DECLARATION', retryable: false, detail: 'malformed port request' };
    for (const op of ['adopt', 'adoptDecision', 'switchRules', 'rules', 'tick', 'step', 'checkpoint']) {
      expect(await callPort(dir, { op, worldId: WORLD, rules: RULES_R2V2_DIGEST, bodyText: body }), op).toEqual(malformed);
    }
    expect(engine.head()).toEqual(before);
  });
});
