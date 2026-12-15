// Principal-facing reads (phase2-gateway §3) on hand-made boundaries: whose body is whose, the
// poll walk over several bodies with a position per body, wake counts, and the refusals that all
// look alike.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { accept, contractIdOf, escrowIdOf, genesis, incarnate, makeWorldEnv, orgIdOf, proposalIdOf, tick } from '@mw/core';
import type { ExpRow, WorldState } from '@mw/core';
import { bodiesOf, bodyOf, contractOf, contractsOf, definitionOf, experienceOf, observedBodyOf, orgOf, orgsOf, perceptionOf, pollOf, proposalOf, researchOf, selfOf } from '../src/index.ts';

const PARAMS = parseStrict(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url)));
const SEED = readFileSync(new URL('../../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const env = makeWorldEnv(SEED, PARAMS);
const G = genesis(env).state;

/** A principal with two bodies: m/1 (dead, born at 0, 3 items, the second "wake") and m/2 (living, born at 5, 2 items). */
function twoBodies(): WorldState {
  const a = incarnate(G, env, 'pm-x', 's/1');
  if (a.code !== 'INCARNATED') throw new Error(a.code);
  const d = a.state.edit();
  const item = (actorId: string, seq: number, attention: ExpRow['attention']): ExpRow => ({ kind: 'daily', ate: false, hunger: '1', fatigue: '0', taxPaid: '0', actorId, seq: String(seq), tick: String(seq), attention });
  d.put('exp', ['m/1', '2'], item('m/1', 2, 'wake'));
  d.put('exp', ['m/1', '3'], item('m/1', 3, 'low'));
  d.put('muse', 'm/1', { ...a.state.get('muse', 'm/1')!, expSeq: '3' });
  d.put('actor', 'm/1', { ...a.state.get('actor', 'm/1')!, status: 'inactive' });
  // a second body, born later
  d.put('actor', 'm/2', { ...a.state.get('actor', 'm/1')!, actorId: 'm/2' });
  d.put('body', 'm/2', { ...a.state.get('body', 'm/1')!, actorId: 'm/2', born: '5' });
  d.put('muse', 'm/2', { ...a.state.get('muse', 'm/1')!, actorId: 'm/2', expSeq: '2' });
  d.put('exp', ['m/2', '1'], item('m/2', 1, 'low'));
  d.put('exp', ['m/2', '2'], item('m/2', 2, 'wake'));
  return d.build();
}

describe('principal-facing reads', () => {
  it('the body of a principal: its muse row; nobody else\'s, and nothing for a stranger', () => {
    expect(bodyOf(G, 'pA')).toBe('n/0/0');
    expect(bodyOf(G, 'pB')).toBe('n/1/0');
    expect(bodyOf(G, 'nobody')).toBeNull();
    expect(selfOf(G, env, 'nobody')).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(perceptionOf(G, env, 'nobody')).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    const self = selfOf(G, env, 'pA');
    expect(self).toMatchObject({ code: 'OK', tick: '0', self: { actorId: 'n/0/0', routine: null, expSeq: '0', liveOrders: [] } });
    const s = twoBodies();
    expect(bodiesOf(s, 'pm-x')).toEqual([
      { actorId: 'm/1', expSeq: '3', active: false },
      { actorId: 'm/2', expSeq: '2', active: true },
    ]);
    expect(bodyOf(s, 'pm-x')).toBe('m/2');
  });

  it('poll walks the bodies oldest first, each from its own position, and counts the wake items left', () => {
    const s = twoBodies();
    const p1 = pollOf(s, { principalId: 'pm-x', positions: [], max: 2 });
    expect(p1).toMatchObject({ code: 'OK', more: true, wakeUnread: '1', positions: [['m/1', '2'], ['m/2', '0']] });
    expect(p1.code === 'OK' ? p1.items.map((i) => `${i.actorId}#${i.seq}`) : []).toEqual(['m/1#1', 'm/1#2']);
    const p2 = pollOf(s, { principalId: 'pm-x', positions: [['m/1', '2']], max: 10 });
    expect(p2.code === 'OK' ? p2.items.map((i) => `${i.actorId}#${i.seq}`) : []).toEqual(['m/1#3', 'm/2#1', 'm/2#2']);
    expect(p2).toMatchObject({ more: false, wakeUnread: '0', positions: [['m/1', '3'], ['m/2', '2']] });
    // an item written late to the older body is still found from the positions
    const d = s.edit();
    d.put('exp', ['m/1', '4'], { kind: 'routineStopped', reason: 'NO_BODY', runs: '1', actorId: 'm/1', seq: '4', tick: '9', attention: 'wake' });
    d.put('muse', 'm/1', { ...s.get('muse', 'm/1')!, expSeq: '4' });
    const late = pollOf(d.build(), { principalId: 'pm-x', positions: [['m/1', '3'], ['m/2', '2']], max: 10 });
    expect(late.code === 'OK' ? late.items.map((i) => `${i.actorId}#${i.seq}`) : []).toEqual(['m/1#4']);
  });

  it('refuses alike: another principal\'s body, a position beyond the log, a stranger', () => {
    const s = twoBodies();
    const NA = { code: 'NOT_AVAILABLE', retryable: false };
    expect(pollOf(s, { principalId: 'pA', positions: [['m/1', '0']], max: 5 })).toEqual(NA);
    expect(pollOf(s, { principalId: 'pm-x', positions: [['m/2', '9']], max: 5 })).toEqual(NA);
    expect(pollOf(s, { principalId: 'nobody', positions: [], max: 5 })).toEqual(NA);
    expect(experienceOf(s, { principalId: 'pA', actorId: 'm/2', from: '1', to: '2' })).toEqual(NA);
    expect(experienceOf(s, { principalId: 'pm-x', from: 'x', to: '2' })).toEqual(NA);
    // default: the living body; an earlier one by name
    expect(experienceOf(s, { principalId: 'pm-x', from: '1', to: '9' })).toMatchObject({ code: 'OK', actorId: 'm/2' });
    const old = experienceOf(s, { principalId: 'pm-x', actorId: 'm/1', from: '2', to: '3' });
    expect(old.code === 'OK' ? old.items.map((i) => i.seq) : []).toEqual(['2', '3']);
  });
});

describe('contracts and delegated bodies (phase3-rules-m1 §6, §8)', () => {
  // pA (n/0/0) offers pB (n/1/0) a delegation of n/0/0 to n/1/0 from the next tick on, and pB accepts
  const cid = contractIdOf('pA', 'g1');
  const run = (): WorldState => {
    let s = G;
    const send = (as: string, body: object): void => {
      const r = accept(s, env, as, JSON.stringify(body));
      if (r.code !== 'ACCEPTED') throw new Error(`${as}: ${r.code}`);
      s = r.state;
    };
    send('pA', { schema: 'contract-v1', key: 'g1', actor: 'n/0/0', parties: ['n/0/0', 'n/1/0'], acceptBy: '5', terms: [{ kind: 'grant', from: 'n/0/0', to: 'n/1/0', ops: ['command'], after: '0', until: '9' }] });
    send('pB', { schema: 'accept-v1', key: 'h1', actor: 'n/1/0', contract: cid });
    s = tick(s, env).state; // T = 1: active, granted from 2
    s = tick(s, env).state; // T = 2: in force
    return s;
  };
  const s = run();

  it('a contract is seen by the owners of its parties only; to anybody else it does not exist', () => {
    const a = contractOf(s, 'pA', cid);
    // the escrow has a balance row per resource (phase3-rules-m1 §3.2), all 0 for a delegation
    expect(a).toMatchObject({ code: 'OK', tick: '2', contract: { contractId: cid, status: 'active', termState: ['granted'] }, escrow: { coin: '0', grain: '0', ore: '0', tools: '0', wood: '0' } });
    expect(contractOf(s, 'pB', cid)).toMatchObject({ code: 'OK' });
    expect(contractOf(s, 'pZ', cid)).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(contractOf(s, 'pA', 'c/000000000000000000000000')).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(contractsOf(s, env, 'pB')).toMatchObject({ code: 'OK', contracts: [{ contractId: cid }] });
    expect(contractsOf(s, env, 'pZ')).toMatchObject({ code: 'OK', contracts: [] });
  });

  it('a delegated body is observable by its delegate while the delegation is in force, and by nobody else', () => {
    const view = observedBodyOf(s, env, 'pB', 'n/0/0');
    expect(view).toMatchObject({ code: 'OK', tick: '2', view: { actorId: 'n/0/0' } });
    expect(observedBodyOf(s, env, 'pA', 'n/0/0')).toMatchObject({ code: 'OK' }); // its owner
    expect(observedBodyOf(s, env, 'pZ', 'n/0/0')).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
    expect(observedBodyOf(s, env, 'pA', 'n/1/0')).toEqual({ code: 'NOT_AVAILABLE', retryable: false }); // no delegation that way
    // the escrow actor has no body: it is never observed
    expect(observedBodyOf(s, env, 'pA', escrowIdOf(cid))).toEqual({ code: 'NOT_AVAILABLE', retryable: false });
  });
});

describe('organisations (phase3-rules-m2 §9)', () => {
  // pA's n/0/0 founds an organisation (head charter); pB's n/1/0 is invited
  const org = orgIdOf('pA', 'o');
  const run = (): WorldState => {
    let s = G;
    const send = (as: string, body: object): void => {
      const r = accept(s, env, as, JSON.stringify(body));
      if (r.code !== 'ACCEPTED') throw new Error(`${as}: ${r.code}`);
      s = r.state;
    };
    send('pA', { schema: 'org-found-v1', key: 'o', actor: 'n/0/0', nameB64: 'R3VpbGQ=', charter: { decision: 'head', votingTicks: '10' } });
    s = tick(s, env).state; // active
    send('pA', { schema: 'org-propose-v1', key: 'p', actor: 'n/0/0', org, action: { kind: 'admit', actor: 'n/1/0' } });
    s = tick(s, env).state; // n/1/0 invited
    send('pA', { schema: 'org-propose-v1', key: 'q', actor: 'n/0/0', org, action: { kind: 'charter', decision: 'majority', votingTicks: '5' } });
    return s;
  };
  const s = run();

  it('an organisation and its proposals are seen by its members’ owners; to anybody else they do not exist', () => {
    const seen = orgOf(s, env, 'pA', org);
    expect(seen).toMatchObject({ code: 'OK', tick: '2', org: { orgId: org, status: 'active' }, treasury: { coin: '0', grain: '0', ore: '0', tools: '0', wood: '0' } });
    expect(seen.code === 'OK' ? seen.proposals.map((q) => [q.proposalId, q.status]) : []).toEqual(
      [
        [proposalIdOf('pA', 'p'), 'executed'],
        [proposalIdOf('pA', 'q'), 'passed'],
      ].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
    );
    const none = { code: 'NOT_AVAILABLE', retryable: false };
    expect(orgOf(s, env, 'pB', org)).toEqual(none); // invited, not a member
    expect(orgOf(s, env, 'pA', 'g/000000000000000000000000')).toEqual(none);
    expect(proposalOf(s, 'pA', proposalIdOf('pA', 'q'))).toMatchObject({ code: 'OK', proposal: { status: 'passed' } });
    expect(proposalOf(s, 'pB', proposalIdOf('pA', 'q'))).toEqual(none);
    expect(proposalOf(s, 'pB', 'q/000000000000000000000000')).toEqual(none);
  });

  it('the principal’s organisations, and its bodies’ invitations with the invited item’s fields', () => {
    expect(orgsOf(s, env, 'pA')).toMatchObject({ code: 'OK', orgs: [{ orgId: org }], invitations: [] });
    expect(orgsOf(s, env, 'pB')).toEqual({
      code: 'OK',
      retryable: false,
      tick: '2',
      orgs: [],
      invitations: [{ org, nameB64: 'R3VpbGQ=', charter: { decision: 'head', votingTicks: '10' }, members: ['n/0/0'] }],
    });
  });
});

describe('research (phase3-rules-m3 §13)', () => {
  it('findings, proposals and known definitions to the body\'s owner only; a definition to the owners of its knowers, the inventor\'s columns to the inventor\'s owner', () => {
    // pA's n/0/0 at the centre: grind {grain 9} makes a finding; the mill is proposed and accepted; it is taught to pB's n/1/0
    let s = G;
    const send = (as: string, body: object): void => {
      const r = accept(s, env, as, JSON.stringify(body));
      if (r.code !== 'ACCEPTED') throw new Error(`${r.code}: ${JSON.stringify(body)}`);
      s = r.state;
    };
    const law = s.get('law', ['grind', 'centre']);
    const mill = { place: 'centre', inputs: law!.inputs, outputs: law!.outputs, steps: [{ kind: 'method', method: 'grind', inputs: law!.inputs, outputs: law!.outputs }] };
    // enough grain for the experiment (a hand edit of the boundary)
    const d = s.edit();
    d.put('balance', ['n/0/0', 'grain'], { actorId: 'n/0/0', resource: 'grain', qty: '50' });
    s = d.build();
    send('pA', { schema: 'command-v1', key: 'e', actor: 'n/0/0', expiresTick: '9', plan: [{ after: '0', ops: [{ kind: 'EXPERIMENT', method: 'grind', inputs: law!.inputs }] }] });
    s = tick(s, env).state;
    send('pA', { schema: 'invent-v1', key: 'mill', actor: 'n/0/0', nameB64: 'TWlsbA==', ...mill });
    for (let i = 0; i < 20; i++) s = tick(s, env).state;
    const own = researchOf(s, 'pA', 'n/0/0');
    if (own.code !== 'OK') throw new Error(own.code);
    expect([own.findings.length, own.inventions.map((i) => i.status), own.knows.length]).toEqual([1, ['accepted'], 1]);
    const none = { code: 'NOT_AVAILABLE', retryable: false };
    expect(researchOf(s, 'pB', 'n/0/0')).toEqual(none);
    const defId = own.knows[0]!.defId;
    expect(definitionOf(s, 'pA', defId)).toMatchObject({ code: 'OK', definition: { defId, inventor: 'n/0/0', flatSteps: '1', methods: ['grind'] } });
    expect(definitionOf(s, 'pB', defId)).toEqual(none);
    send('pA', { schema: 'contract-v1', key: 't', actor: 'n/0/0', parties: ['n/0/0', 'n/1/0'], acceptBy: '40', terms: [{ kind: 'teach', from: 'n/0/0', to: 'n/1/0', def: defId, after: '0', spec: null }] });
    send('pB', { schema: 'accept-v1', key: 'a', actor: 'n/1/0', contract: contractIdOf('pA', 't') });
    s = tick(s, env).state;
    const taught = definitionOf(s, 'pB', defId);
    if (taught.code !== 'OK') throw new Error(taught.code);
    expect(Object.keys(taught.definition).sort()).toEqual(['defId', 'inputs', 'nameB64', 'outputs', 'place', 'steps']);
    expect(definitionOf(s, 'pA', `d/${'0'.repeat(24)}`)).toEqual(none);
  });
});
