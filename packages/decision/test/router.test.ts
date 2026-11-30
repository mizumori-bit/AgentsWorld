import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { adoptionShapeProblem } from '../../core/src/index.ts';
import {
  DecisionConfigError,
  ProviderRegistry,
  adoptionBody,
  buildAdoption,
  buildRequest,
  decide,
  route,
  ruleStub,
  swapStub,
  unavailableStub,
} from '../src/index.ts';
import type { DecisionRequest, Provider, ProviderAnswer, RoutingPolicy } from '../src/index.ts';

const request = (over: Partial<Parameters<typeof buildRequest>[0]> = {}): DecisionRequest =>
  buildRequest({
    worldId: 'w-test',
    requestId: 'r1',
    use: 'exec-condition',
    role: 'judge',
    subject: 'A',
    observedTick: '3',
    input: { question: 'may-transfer', qty: '3' },
    allowedResultType: 'boolean',
    deadlineTick: '9',
    ...over,
  });

const POLICY: RoutingPolicy = { policyVersion: 'p1' };

/** A provider with a spy-able decide and a fixed answer. */
function fixed(providerId: string, answer: ProviderAnswer | (() => ProviderAnswer), over: Parameters<typeof ruleStub>[1] = {}): Provider {
  const base = ruleStub([], { providerId, ...over });
  return { descriptor: base.descriptor, decide: () => (typeof answer === 'function' ? answer() : answer) };
}

describe('buildRequest and the adoption envelope', () => {
  it('computes inputDigest = H("decision-input-v1", input)', () => {
    const r = request();
    expect(r.inputDigest).toBe(createHash('sha256').update('["decision-input-v1",{"qty":"3","question":"may-transfer"}]').digest('hex'));
    expect(r).toEqual({
      schemaVersion: '1',
      worldId: 'w-test',
      requestId: 'r1',
      use: 'exec-condition',
      role: 'judge',
      subject: 'A',
      observedTick: '3',
      input: { question: 'may-transfer', qty: '3' },
      inputDigest: r.inputDigest,
      allowedResultType: 'boolean',
      deadlineTick: '9',
    });
    // key order of the input does not matter
    expect(request({ input: { qty: '3', question: 'may-transfer' } }).inputDigest).toBe(r.inputDigest);
    expect(request({ input: null }).inputDigest).not.toBe(r.inputDigest);
  });

  it('rejects malformed request fields as configuration errors', () => {
    expect(() => request({ requestId: 'not an id' })).toThrow(DecisionConfigError);
    expect(() => request({ worldId: '' })).toThrow(DecisionConfigError);
    expect(() => request({ use: 'oracle' as never })).toThrow(DecisionConfigError);
    expect(() => request({ allowedResultType: 'float' as never })).toThrow(DecisionConfigError);
    expect(() => request({ observedTick: '03' })).toThrow(DecisionConfigError);
    expect(() => request({ input: { n: 1 } as never })).toThrow(/not a C1 value/);
  });

  it('the envelope built from a request and its result has exactly the profile §11.2 shape', () => {
    const registry = new ProviderRegistry([ruleStub([{ value: true, evidenceRefs: ['ev/7'] }])]);
    const r = request();
    const result = decide(r, registry, POLICY);
    expect(result).toEqual({
      worldId: 'w-test',
      requestId: 'r1',
      inputDigest: r.inputDigest,
      providerId: 'stub/rule',
      providerVersion: '1',
      policyVersion: 'p1',
      status: 'resolved',
      resultType: 'boolean',
      value: true,
      evidenceRefs: ['ev/7'],
    });
    const envelope = buildAdoption(r, result);
    expect(envelope).toEqual({ schema: 'decision-adoption-v1', request: r, result });
    expect(adoptionShapeProblem(envelope as never)).toBeNull(); // core's structural check accepts it
    expect(JSON.parse(adoptionBody(r, result))).toEqual(envelope);
    expect(adoptionBody(r, result)).not.toMatch(/\s/); // canonical text
  });
});

describe('stubs', () => {
  it('rule stub: first matching row decides; no match abstains', () => {
    const stub = ruleStub([
      { when: { subject: 'B' }, value: false },
      { when: { use: 'exec-condition', input: { qty: '3', question: 'may-transfer' } }, value: true, evidenceRefs: ['ev/1'] },
      { when: { role: 'judge' }, value: false },
    ]);
    expect(stub.decide(request())).toEqual({ status: 'resolved', value: true, evidenceRefs: ['ev/1'] });
    expect(stub.decide(request({ subject: 'B' }))).toEqual({ status: 'resolved', value: false, evidenceRefs: [] });
    expect(stub.decide(request({ input: { other: 'x' } }))).toEqual({ status: 'resolved', value: false, evidenceRefs: [] }); // third row
    expect(stub.decide(request({ input: { other: 'x' }, role: 'clerk' }))).toEqual({ status: 'abstained', value: null, evidenceRefs: [] });
    expect(ruleStub([]).decide(request())).toEqual({ status: 'abstained', value: null, evidenceRefs: [] });
  });

  it('descriptors: three distinct providers with the same contract', () => {
    const rule = ruleStub([{ value: true }]).descriptor;
    const swap = swapStub([{ value: true }]).descriptor;
    const down = unavailableStub().descriptor;
    expect([rule.providerId, swap.providerId, down.providerId]).toEqual(['stub/rule', 'stub/swap', 'stub/down']);
    expect([rule.priority, swap.priority, down.priority]).toEqual(['10', '20', '30']);
    for (const d of [rule, swap, down]) {
      expect(d).toMatchObject({ version: '1', available: true, languages: ['*'], roles: ['*'] });
      expect(d.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(d.uses).toEqual(['exec-condition', 'npc-choice', 'precedent', 'nli', 'classification']);
      expect(d.resultTypes).toEqual(['boolean', 'choice', 'score', 'nli']);
    }
    // the digest identifies implementation and configuration
    expect(new Set([rule.digest, swap.digest, down.digest]).size).toBe(3);
    expect(ruleStub([{ value: true }]).descriptor.digest).toBe(rule.digest);
    expect(ruleStub([{ value: false }]).descriptor.digest).not.toBe(rule.digest);
    expect(ruleStub([{ value: true }], { version: '2' }).descriptor.digest).not.toBe(rule.digest);
  });

  it('unavailable stub always answers unavailable', () => {
    const down = unavailableStub();
    for (const r of [request(), request({ use: 'nli', allowedResultType: 'nli' })]) {
      expect(down.decide(r)).toEqual({ status: 'unavailable', value: null, evidenceRefs: [] });
    }
  });
});

describe('route: exactly one provider, chosen deterministically', () => {
  const rule = ruleStub([{ value: true }]);
  const swap = swapStub([{ value: false }]);
  const down = unavailableStub();
  const all = (): ProviderRegistry => new ProviderRegistry([swap, down, rule]); // registration order must not matter

  it('without explicit routes: lowest priority number wins, ties broken by providerId', () => {
    expect(route(request(), all(), POLICY)).toEqual({ selected: rule.descriptor, policyVersion: 'p1' });
    const tie = new ProviderRegistry([ruleStub([], { providerId: 'b', priority: '5' }), ruleStub([], { providerId: 'a', priority: '5' }), ruleStub([], { providerId: 'c', priority: '6' })]);
    expect(route(request(), tie, POLICY).selected?.providerId).toBe('a');
    const numeric = new ProviderRegistry([ruleStub([], { providerId: 'x', priority: '10' }), ruleStub([], { providerId: 'y', priority: '9' })]);
    expect(route(request(), numeric, POLICY).selected?.providerId).toBe('y'); // 9 < 10 as integers, not as strings
  });

  it('explicit routes are an ordered allow-list per use', () => {
    const policy = (ids: string[]): RoutingPolicy => ({ policyVersion: 'p2', routes: { 'exec-condition': ids } });
    expect(route(request(), all(), policy(['stub/swap', 'stub/rule'])).selected?.providerId).toBe('stub/swap');
    expect(route(request(), all(), policy(['stub/down'])).selected?.providerId).toBe('stub/down');
    expect(route(request(), all(), policy(['nobody', 'stub/rule'])).selected?.providerId).toBe('stub/rule');
    expect(route(request(), all(), policy([]))).toEqual({ selected: null, status: 'unsupported', policyVersion: 'p2' });
    expect(route(request(), all(), policy(['nobody']))).toMatchObject({ selected: null, status: 'unsupported' });
    // a route for another use does not affect this one
    expect(route(request(), all(), { policyVersion: 'p2', routes: { nli: ['stub/down'] } }).selected?.providerId).toBe('stub/rule');
  });

  it('eligibility: use, role, result type, language, availability, exclusion', () => {
    const narrow = ruleStub([], { providerId: 'narrow', priority: '1', uses: ['nli'], roles: ['judge'], resultTypes: ['nli'], languages: ['ja'] });
    const registry = new ProviderRegistry([narrow, rule]);
    const nli = request({ use: 'nli', allowedResultType: 'nli' });
    expect(route(nli, registry, POLICY).selected?.providerId).toBe('narrow');
    expect(route(request(), registry, POLICY).selected?.providerId).toBe('stub/rule'); // wrong use for "narrow"
    expect(route(request({ use: 'nli', allowedResultType: 'score' }), registry, POLICY).selected?.providerId).toBe('stub/rule'); // wrong result type
    expect(route(request({ use: 'nli', allowedResultType: 'nli', role: 'clerk' }), registry, POLICY).selected?.providerId).toBe('stub/rule'); // wrong role
    expect(route(nli, registry, { policyVersion: 'p1', language: 'ja' }).selected?.providerId).toBe('narrow');
    expect(route(nli, registry, { policyVersion: 'p1', language: 'en' }).selected?.providerId).toBe('stub/rule'); // "*" covers en
    expect(route(nli, registry, { policyVersion: 'p1', exclude: ['narrow'] }).selected?.providerId).toBe('stub/rule');
    expect(route(nli, registry, { policyVersion: 'p1', exclude: ['narrow', 'stub/rule'] })).toMatchObject({ selected: null, status: 'unsupported' });
    // a provider marked out of service is never selected, even when it is the explicit route
    const off = new ProviderRegistry([ruleStub([], { providerId: 'off', priority: '1', available: false }), swap]);
    expect(route(request(), off, POLICY).selected?.providerId).toBe('stub/swap');
    expect(route(request(), off, { policyVersion: 'p1', routes: { 'exec-condition': ['off'] } })).toMatchObject({ selected: null });
    expect(route(request(), new ProviderRegistry(), POLICY)).toEqual({ selected: null, status: 'unsupported', policyVersion: 'p1' });
  });

  it('is pure: it calls no provider and gives the same answer every time', () => {
    const spies = [rule, swap, down].map((p) => vi.spyOn(p, 'decide'));
    const registry = all();
    const first = route(request(), registry, POLICY);
    for (let i = 0; i < 5; i++) expect(route(request(), registry, POLICY)).toEqual(first);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    spies.forEach((s) => s.mockRestore());
  });

  it('property: the selection does not depend on registration order', () => {
    const ids = ['p/a', 'p/b', 'p/c', 'p/d', 'p/e'];
    const specArb = fc.array(
      fc.record({ priority: fc.integer({ min: 0, max: 3 }).map(String), available: fc.boolean(), nliOnly: fc.boolean() }),
      { minLength: 5, maxLength: 5 },
    );
    fc.assert(
      fc.property(specArb, fc.shuffledSubarray([0, 1, 2, 3, 4], { minLength: 5 }), fc.option(fc.shuffledSubarray(ids), { nil: undefined }), (specs, order, explicit) => {
        const make = (i: number): Provider => ruleStub([], { providerId: ids[i]!, priority: specs[i]!.priority, available: specs[i]!.available, ...(specs[i]!.nliOnly ? { uses: ['nli'] as const } : {}) });
        const policy: RoutingPolicy = explicit === undefined ? POLICY : { policyVersion: 'p1', routes: { 'exec-condition': explicit } };
        const a = route(request(), new ProviderRegistry([0, 1, 2, 3, 4].map(make)), policy);
        const b = route(request(), new ProviderRegistry(order.map(make)), policy);
        expect(b).toEqual(a);
        if (a.selected !== null) {
          const spec = specs[ids.indexOf(a.selected.providerId)]!;
          expect(spec.available && !spec.nliOnly).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('registry and policy misconfiguration is an error, not a routing outcome', () => {
    expect(() => new ProviderRegistry([rule, ruleStub([{ value: false }])])).toThrow(/already registered/);
    expect(() => new ProviderRegistry([ruleStub([], { providerId: 'bad id' })])).toThrow(DecisionConfigError);
    expect(() => new ProviderRegistry([ruleStub([], { priority: '-1' })])).toThrow(DecisionConfigError);
    expect(() => new ProviderRegistry([ruleStub([], { uses: ['oracle' as never] })])).toThrow(DecisionConfigError);
    expect(() => route(request(), all(), { policyVersion: 'not an id' })).toThrow(DecisionConfigError);
    const r = all();
    expect(r.size).toBe(3);
    expect(r.descriptors().map((d) => d.providerId)).toEqual(['stub/down', 'stub/rule', 'stub/swap']);
    expect(r.unregister('stub/rule').unregister('nobody').size).toBe(2);
    expect(r.get('stub/rule')).toBeUndefined();
  });
});

describe('decide: one call, no fan-out, no fallback', () => {
  it('calls exactly the routed provider', () => {
    const rule = ruleStub([{ value: true }]);
    const swap = swapStub([{ value: false }]);
    const down = unavailableStub();
    const spies = { rule: vi.spyOn(rule, 'decide'), swap: vi.spyOn(swap, 'decide'), down: vi.spyOn(down, 'decide') };
    const registry = new ProviderRegistry([rule, swap, down]);
    const result = decide(request(), registry, POLICY);
    expect(result).toMatchObject({ providerId: 'stub/rule', status: 'resolved', value: true, policyVersion: 'p1' });
    expect(spies.rule).toHaveBeenCalledTimes(1);
    expect(spies.rule).toHaveBeenCalledWith(request());
    expect(spies.swap).not.toHaveBeenCalled();
    expect(spies.down).not.toHaveBeenCalled();
  });

  it('an unavailable or abstaining provider is not followed by another one', () => {
    const rule = ruleStub([{ value: true }]);
    const down = unavailableStub({ priority: '1' });
    const silent = ruleStub([], { providerId: 'silent', priority: '2' });
    const spy = vi.spyOn(rule, 'decide');
    const registry = new ProviderRegistry([rule, down, silent]);
    expect(decide(request(), registry, POLICY)).toMatchObject({ providerId: 'stub/down', status: 'unavailable', value: null, evidenceRefs: [] });
    expect(decide(request(), registry, { policyVersion: 'p1', exclude: ['stub/down'] })).toMatchObject({ providerId: 'silent', status: 'abstained', value: null });
    expect(spy).not.toHaveBeenCalled();
  });

  it('no eligible provider: unsupported, attributed to the router, nobody called', () => {
    const nli = ruleStub([{ value: true }], { uses: ['nli'] });
    const spy = vi.spyOn(nli, 'decide');
    const result = decide(request(), new ProviderRegistry([nli]), POLICY);
    expect(result).toEqual({
      worldId: 'w-test',
      requestId: 'r1',
      inputDigest: request().inputDigest,
      providerId: 'sys/router',
      providerVersion: '0',
      policyVersion: 'p1',
      status: 'unsupported',
      resultType: 'boolean',
      value: null,
      evidenceRefs: [],
    });
    expect(spy).not.toHaveBeenCalled();
    expect(decide(request(), new ProviderRegistry(), POLICY).status).toBe('unsupported');
  });

  it('a provider outside its contract counts as unavailable; the result is always well-formed', () => {
    const cases: [string, ProviderAnswer | (() => ProviderAnswer)][] = [
      ['wrong value type', { status: 'resolved', value: 'yes', evidenceRefs: [] }],
      ['null value while resolved', { status: 'resolved', value: null, evidenceRefs: [] }],
      ['unknown status', { status: 'done' as never, value: true, evidenceRefs: [] }],
      ['evidence that is not an Id', { status: 'resolved', value: true, evidenceRefs: ['not an id'] }],
      ['a JSON number', { status: 'resolved', value: 1 as never, evidenceRefs: [] }],
      ['no answer at all', undefined as never],
      [
        'a throwing provider',
        () => {
          throw new Error('boom');
        },
      ],
    ];
    for (const [name, answer] of cases) {
      const result = decide(request(), new ProviderRegistry([fixed('odd', answer)]), POLICY);
      expect(result, name).toMatchObject({ providerId: 'odd', status: 'unavailable', value: null, evidenceRefs: [] });
      expect(adoptionShapeProblem(buildAdoption(request(), result) as never), name).toBeNull();
    }
    // a value attached to a non-resolved status is dropped
    const leaky = decide(request(), new ProviderRegistry([fixed('leaky', { status: 'abstained', value: true, evidenceRefs: ['ev/1'] })]), POLICY);
    expect(leaky).toMatchObject({ status: 'abstained', value: null, evidenceRefs: ['ev/1'] });
  });

  it.each([
    ['boolean', false],
    ['choice', 'option-b'],
    ['score', '17'],
    ['nli', 'contradiction'],
  ] as const)('typed results: %s', (allowedResultType, value) => {
    const r = request({ allowedResultType });
    const result = decide(r, new ProviderRegistry([ruleStub([{ value }])]), POLICY);
    expect(result).toMatchObject({ status: 'resolved', resultType: allowedResultType, value });
    expect(adoptionShapeProblem(buildAdoption(r, result) as never)).toBeNull();
  });
});

describe('structure: the decision package is pure and one-directional', () => {
  const root = new URL('../', import.meta.url);

  it('depends only on @mw/canon and @mw/core; no SDK, no HTTP, nothing asynchronous', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as Record<string, Record<string, string> | undefined>;
    expect(Object.keys(pkg['dependencies'] ?? {}).sort()).toEqual(['@mw/canon', '@mw/core']);
    const src = new URL('src/', root);
    for (const file of readdirSync(src).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(new URL(file, src), 'utf8');
      for (const m of text.matchAll(/from\s+'([^']+)'/g)) expect(m[1], `${file} imports ${m[1]!}`).toMatch(/^(@mw\/canon|@mw\/core|\.\/[a-z]+\.ts)$/);
      expect(text).not.toMatch(/\b(async|await|Promise|fetch|setTimeout)\b/);
    }
  });
});
