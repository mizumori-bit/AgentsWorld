// The secrecy of laws and inventions at the gateway (phase3-rules-m3 §13, §15 "秘匿の差分試験"): two world states
// that differ only in what pA may not know — the laws, the qualities of the places, the other bodies' findings,
// proposals and knowledge, the definitions pA's bodies do not know, and the inventor's columns of a definition pA
// was taught — give pA byte-identical answers to every tool, reads and writes alike. The worlds are core states
// read through the engine's principal-facing reads (no files, no clock); both gateways have the same cursor key
// and random source.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalize, parseStrict } from '@mw/canon';
import { accept, contractIdOf, defIdOf, genesis, inventionIdOf, makeWorldEnv, tick } from '@mw/core';
import type { DefRow, G2Params, WorldEnv, WorldState } from '@mw/core';
import {
  contractOf,
  contractsOf,
  definitionOf,
  experienceOf,
  observedBodyOf,
  orgOf,
  orgsOf,
  perceptionOf,
  pollOf,
  proposalOf,
  inventionOf,
  researchOf,
  researchPageOf,
  selfOf,
} from '@mw/engine';
import type { AcceptResponse } from '@mw/engine';
import { GatewayStore, MuseGateway, RULE_TOPICS } from '../src/index.ts';
import type { Sight, ToolResult, WorldLink } from '../src/index.ts';

const PARAMS = parseStrict(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url))) as unknown as G2Params;
const SEED = readFileSync(new URL('../../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const WORLD_ID = 'w-secrecy';
const A = 'n/0/0';
const B = 'n/1/0';
const C = 'n/2/0';
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

/** A world link over a core state held in memory: the engine's own principal-facing reads, and core's accept. */
class StateLink implements WorldLink {
  readonly mode = 'writer' as const;
  readonly worldId = WORLD_ID;
  readonly params = PARAMS;
  readonly dir = null;
  state: WorldState;
  readonly #env: WorldEnv;

  constructor(state: WorldState, env: WorldEnv) {
    this.state = state;
    this.#env = env;
  }

  submit(principalId: string, rawBody: Uint8Array | string): Promise<AcceptResponse> {
    const r = accept(this.state, this.#env, principalId, rawBody);
    switch (r.code) {
      case 'ACCEPTED':
        this.state = r.state;
        return Promise.resolve({ code: 'ACCEPTED', retryable: false, receipt: r.receipt });
      case 'DUPLICATE':
        return Promise.resolve({ code: 'DUPLICATE', retryable: false, receipt: r.receipt });
      case 'INVALID_DECLARATION':
        return Promise.resolve({ code: 'INVALID_DECLARATION', retryable: false, detail: r.detail });
      case 'KEY_REUSED':
        return Promise.resolve({ code: 'KEY_REUSED', retryable: false });
      case 'NOT_AVAILABLE':
        return Promise.resolve({ code: 'NOT_AVAILABLE', retryable: false });
      case 'BUSY':
        return Promise.resolve({ code: 'BUSY', retryable: true, retryAfterTick: r.retryAfterTick });
    }
  }

  self = (p: string): Promise<never> => Promise.resolve(selfOf(this.state, this.#env, p) as never);
  perceive = (p: string): Promise<never> => Promise.resolve(perceptionOf(this.state, this.#env, p) as never);
  poll = (p: string, positions: readonly (readonly [string, string])[], max: number): Promise<never> => Promise.resolve(pollOf(this.state, { principalId: p, positions, max }) as never);
  experience = (request: Parameters<WorldLink['experience']>[0]): Promise<never> => Promise.resolve(experienceOf(this.state, request) as never);
  contract = (p: string, id: string): Promise<never> => Promise.resolve(contractOf(this.state, p, id) as never);
  contracts = (p: string): Promise<never> => Promise.resolve(contractsOf(this.state, this.#env, p) as never);
  observe = (p: string, actorId: string): Promise<never> => Promise.resolve(observedBodyOf(this.state, this.#env, p, actorId) as never);
  org = (p: string, id: string): Promise<never> => Promise.resolve(orgOf(this.state, this.#env, p, id) as never);
  orgs = (p: string): Promise<never> => Promise.resolve(orgsOf(this.state, this.#env, p) as never);
  proposal = (p: string, id: string): Promise<never> => Promise.resolve(proposalOf(this.state, p, id) as never);
  research = (request: Parameters<WorldLink['research']>[0]): Promise<never> => Promise.resolve(researchPageOf(this.state, request) as never);
  invention = (p: string, id: string): Promise<never> => Promise.resolve(inventionOf(this.state, p, id) as never);
  definition = (p: string, defId: string): Promise<never> => Promise.resolve(definitionOf(this.state, p, defId) as never);
  intervalMs = (): Promise<number | null> => Promise.resolve(null);

  /** Run `n` ticks of the world. */
  advance(n: number): void {
    for (let i = 0; i < n; i++) this.state = tick(this.state, this.#env).state;
  }
}

/** The other bodies within sight, read from the same state (as the gateway's sight reads the world's database). */
function stateSight(link: StateLink): Sight {
  return {
    bodiesNear: (observer, _tick, radius) => {
      const me = link.state.get('body', observer);
      if (me === undefined) return null;
      const near = (a: string, b: string): boolean => {
        const d = BigInt(a) - BigInt(b);
        return (d < 0n ? -d : d) <= radius;
      };
      return link.state
        .rows('body')
        .filter((b) => b.actorId !== observer && near(b.x, me.x) && near(b.y, me.y) && link.state.get('actor', b.actorId)?.status === 'active')
        .map((b) => ({ actorId: b.actorId, x: b.x, y: b.y }))
        .sort((x, y) => Buffer.compare(Buffer.from(x.actorId), Buffer.from(y.actorId)));
    },
    close: () => undefined,
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** A gateway over `state`, with pA registered; the same token, cursor key and random source in every call. */
async function gatewayOver(state: WorldState, env: WorldEnv): Promise<{ gw: MuseGateway; link: StateLink; token: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mw-secrecy-'));
  let n = 0;
  const random = (bytes: number): Uint8Array => new Uint8Array(createHash('sha512').update(`r${String(n++)}`).digest().subarray(0, bytes));
  const store = GatewayStore.open(dir, WORLD_ID, { random, cursorKey: new Uint8Array(32).fill(7) });
  const link = new StateLink(state, env);
  const gw = new MuseGateway({ link, store, sight: stateSight(link), clock: { nowMs: () => 1_800_000_000_000 }, limits: { readsPerMinute: 100_000, writesPerMinute: 100_000 } });
  cleanups.push(() => {
    gw.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const { code } = store.invite({ nowMs: 0, principalId: 'pA' });
  const token = (await gw.call('register', null, { code }))['token'] as string;
  return { gw, link, token };
}

type History = { state: WorldState; env: WorldEnv; mill: string; toolmaker: string; double: string; teachContract: string; grantContract: string };

/**
 * A history in which both principals research at their settlement centres:
 *  - pA (n/0/0) observes grind {grain 9} (complete) and press {grain 4} (partial), invents the Mill (accepted) and a
 *    proposal without evidence (rejected), buys the Double from pB (a teach and a pay at after 0) and APPLYs the Mill;
 *  - pB (n/1/0) invents the Toolmaker (press) and the Double (two Toolmakers, a use step), and grants pA command
 *    over its body.
 * pA never learns the Toolmaker: in the Double it is a definition pA's bodies do not know.
 */
function history(): History {
  const env = makeWorldEnv(SEED, PARAMS);
  let s = genesis(env).state;
  const d = s.edit();
  for (const a of [A, B]) d.put('balance', [a, 'grain'], { actorId: a, resource: 'grain', qty: '80' });
  s = d.build();
  const T = (): number => Number(s.get('clock', 'clock')?.tick ?? '0');
  const send = (as: string, body: object): void => {
    const r = accept(s, env, as, canonicalize(body));
    if (r.code !== 'ACCEPTED') throw new Error(`${as}: ${r.code} ${canonicalize(body)}`);
    s = r.state;
  };
  const ticks = (n: number): void => {
    for (let i = 0; i < n; i++) s = tick(s, env).state;
  };
  const command = (key: string, actor: string, ops: object[]): object => ({
    schema: 'command-v1',
    key,
    actor,
    expiresTick: String(T() + 50),
    plan: ops.map((op, i) => ({ after: i === 0 ? '0' : '1', ops: [op] })),
  });
  const grind = { kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } };
  const press = { kind: 'method', method: 'press', inputs: { grain: '8' }, outputs: { tools: '1' } };
  send('pA', command('pa-exp', A, [
    { kind: 'EXPERIMENT', method: 'grind', inputs: { grain: '9' } },
    { kind: 'EXPERIMENT', method: 'press', inputs: { grain: '4' } },
  ]));
  send('pB', command('pb-exp', B, [
    { kind: 'EXPERIMENT', method: 'grind', inputs: { grain: '9' } },
    { kind: 'EXPERIMENT', method: 'press', inputs: { grain: '8' } },
  ]));
  ticks(3);
  send('pA', { schema: 'invent-v1', key: 'mill', actor: A, nameB64: b64('Mill'), place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [grind] });
  send('pA', { schema: 'invent-v1', key: 'guess', actor: A, nameB64: b64('Guess'), place: 'centre', inputs: { grain: '8' }, outputs: { tools: '1' }, steps: [press] });
  send('pB', { schema: 'invent-v1', key: 'tool', actor: B, nameB64: b64('Toolmaker'), place: 'centre', inputs: { grain: '8' }, outputs: { tools: '1' }, steps: [press] });
  ticks(20);
  const mill = defIdOf(inventionIdOf('pA', 'mill'));
  const toolmaker = defIdOf(inventionIdOf('pB', 'tool'));
  const double = defIdOf(inventionIdOf('pB', 'double'));
  send('pB', { schema: 'invent-v1', key: 'double', actor: B, nameB64: b64('Double'), place: 'centre', inputs: { grain: '16' }, outputs: { tools: '2' }, steps: [{ kind: 'use', def: toolmaker, times: '2' }] });
  ticks(8);
  // pB sells the Double to pA: the teach and the pay at after 0; and lends pA its body
  send('pB', {
    schema: 'contract-v1',
    key: 'sell-double',
    actor: B,
    parties: [B, A],
    acceptBy: String(T() + 20),
    terms: [
      { kind: 'deposit', party: A, resource: 'coin', qty: '5' },
      { kind: 'pay', to: B, resource: 'coin', qty: '5', after: '0', onDelivery: null, onBreach: null },
      { kind: 'teach', from: B, to: A, def: double, after: '0', spec: { place: 'centre', inputs: { grain: '16' }, outputs: { tools: '2' } } },
    ],
  });
  send('pB', { schema: 'contract-v1', key: 'lend', actor: B, parties: [B, A], acceptBy: String(T() + 20), terms: [{ kind: 'grant', from: B, to: A, ops: ['cancel', 'command'], after: '0', until: '400' }] });
  ticks(1);
  send('pA', { schema: 'accept-v1', key: 'buy', actor: A, contract: contractIdOf('pB', 'sell-double') });
  send('pA', { schema: 'accept-v1', key: 'borrow', actor: A, contract: contractIdOf('pB', 'lend') });
  ticks(2);
  send('pA', command('pa-apply', A, [{ kind: 'APPLY', def: mill }]));
  ticks(3);
  return { state: s, env, mill, toolmaker, double, teachContract: contractIdOf('pB', 'sell-double'), grantContract: contractIdOf('pB', 'lend') };
}

/**
 * `state` with everything pA may not know changed: every law and every grade; pB's and n/2/0's findings, proposals and
 * knowledge; the Toolmaker (no body of pA's knows it) and a new definition; the inventor's columns of the Double (pA
 * was taught it); pA's own rows, the Mill (pA invented it) and the Double's visible columns stay.
 */
function perturbed(h: History): WorldState {
  const s = h.state;
  const d = s.edit();
  for (const l of s.rows('law')) {
    if (l.method === 'heat') d.delete('law', [l.method, l.place]);
    else d.put('law', [l.method, l.place], { ...l, minGrade: '9', inputs: { wood: '7' }, outputs: { ore: '1' } });
  }
  d.put('law', ['soak', 'centre'], { method: 'soak', place: 'centre', inputs: { ore: '1' }, outputs: { grain: '3' }, minGrade: '0' });
  for (const site of s.rows('site')) d.put('site', `${site.x},${site.y}`, { ...site, grade: String((Number(site.grade) + 3) % 10) });
  for (const id of s.findingIdsOf(B)) d.delete('finding', [B, id]);
  d.put('finding', [C, 'f'.repeat(24)], { actorId: C, findingId: 'f'.repeat(24), method: 'soak', place: 'mine', inputs: { ore: '3' }, outputs: { grain: '1' }, x: '1', y: '1', tick: '1' });
  for (const id of s.inventionIdsOf(B)) {
    const inv = s.get('invention', id)!;
    d.put('invention', id, { ...inv, nameB64: b64('changed'), status: 'rejected', reasons: [{ code: 'LIMIT', step: null, detail: null }] });
  }
  d.delete('know', [B, h.toolmaker]);
  d.put('know', [C, h.mill], { actorId: C, defId: h.mill, tick: '5', via: 'taught', contract: null });
  d.put('know', [C, h.double], { actorId: C, defId: h.double, tick: '5', via: 'taught', contract: null });
  const tool = s.get('def', h.toolmaker)!;
  d.put('def', h.toolmaker, { ...tool, inventor: C, nameB64: b64('Other'), inputs: { grain: '99' }, outputs: { ore: '1' }, steps: [{ kind: 'method', method: 'soak', inputs: { grain: '99' }, outputs: { ore: '1' } }], methods: ['soak'], flatSteps: '7', createdTick: '1' });
  const double = s.get('def', h.double)!;
  d.put('def', h.double, { ...double, inventor: C, createdTick: '2', invention: `i/${'e'.repeat(24)}`, methods: ['heat', 'soak'], flatSteps: '33' });
  const extra: DefRow = { ...tool, defId: `d/${'9'.repeat(24)}`, invention: `i/${'9'.repeat(24)}`, inventor: B };
  d.put('def', extra.defId, extra);
  d.put('know', [B, extra.defId], { actorId: B, defId: extra.defId, tick: '9', via: 'invented', contract: null });
  return d.build();
}

describe('phase3-rules-m3 §13 at the gateway: pA is told the same, whatever it may not know', () => {
  it('every answer to pA is byte-identical when the laws, the grades, others’ research and the definitions pA does not know differ', async () => {
    const h = history();
    // the history is what it should be (so that the comparison below is not empty)
    expect(h.state.get('know', [A, h.mill])).toMatchObject({ via: 'invented' });
    expect(h.state.get('know', [A, h.double])).toMatchObject({ via: 'taught', contract: h.teachContract });
    expect(h.state.get('know', [A, h.toolmaker])).toBeUndefined();
    expect(h.state.get('know', [B, h.toolmaker])).toMatchObject({ via: 'invented' });
    const other = perturbed(h);
    expect(other.rows('law')).not.toEqual(h.state.rows('law'));
    const one = await gatewayOver(h.state, h.env);
    const two = await gatewayOver(other, h.env);
    expect(one.token).toBe(two.token);

    const answers: [string, string][] = [];
    const both = async (name: string, args: object = {}): Promise<ToolResult> => {
      const x = await one.gw.call(name, one.token, args);
      const y = await two.gw.call(name, two.token, args);
      expect(canonicalize(y as never), `${name} ${JSON.stringify(args)}`).toBe(canonicalize(x as never));
      answers.push([name, canonicalize(x)]);
      return x;
    };
    const NA = { code: 'NOT_AVAILABLE', retryable: false };
    const nowhere = `d/${'0'.repeat(24)}`;

    const reads = async (): Promise<void> => {
      await both('get_self');
      await both('observe');
      await both('observe', { map: true });
      await both('observe', { actor: B }); // the body pB lends pA: what it sees, nothing of its research
      let cursor: string | undefined;
      for (;;) {
        const page = await both('poll', { max: 7, ...(cursor === undefined ? {} : { cursor }) });
        cursor = page['cursor'] as string;
        if (page['more'] !== true) break;
      }
      await both('get_experience', { from: '1', to: '200' });
      await both('list_contracts');
      await both('get_contract', { contract: h.teachContract });
      await both('get_contract', { contract: h.grantContract });
      await both('list_orgs');
      const research = await both('get_research');
      expect(research).toMatchObject({ code: 'OK', actorId: A });
      expect(await both('get_research', { actor: B })).toEqual(NA); // delegated to pA: still not pA's to see
      expect(await both('get_research', { actor: C })).toEqual(NA);
      // pages of decided proposals, and each proposal by its id: pA's own; pB's are nowhere for pA
      let older = (await both('get_research', { max: 1 }))['older'];
      while (typeof older === 'string') older = (await both('get_research', { max: 1, before: older }))['older'];
      for (const id of h.state.inventionIdsOf(A)) expect(await both('get_invention', { invention: id })).toMatchObject({ code: 'OK' });
      for (const id of h.state.inventionIdsOf(B)) {
        expect(await both('get_invention', { invention: id })).toEqual(NA);
        expect(await both('get_research', { before: id })).toEqual(NA);
      }
      expect(await both('get_invention', { invention: `i/${'0'.repeat(24)}` })).toEqual(NA);
      expect(await both('get_definition', { def: h.mill })).toMatchObject({ code: 'OK', definition: { inventor: A, name: 'Mill', methods: ['grind'], flatSteps: '1' } });
      const taught = await both('get_definition', { def: h.double });
      expect(taught).toMatchObject({ code: 'OK', definition: { name: 'Double', steps: [{ kind: 'use', def: h.toolmaker, times: '2', known: false }] } });
      expect(Object.keys(taught['definition'] as object).sort()).toEqual(['defId', 'inputs', 'name', 'nameB64', 'outputs', 'place', 'steps']);
      expect(await both('get_definition', { def: h.toolmaker })).toEqual(NA); // pA commands B, which knows it: still not pA's
      expect(await both('get_definition', { def: `d/${'9'.repeat(24)}` })).toEqual(NA);
      expect(await both('get_definition', { def: nowhere })).toEqual(NA);
      for (const topic of RULE_TOPICS) await both('rules', { topic });
    };

    await reads();
    // pA's writes that run no law: an invention resting on a definition pA does not know, offers to teach what pA does
    // not know (the offer does not look at what pA knows, nor whether the definition exists), an ASSAY of the body
    // delegated to pA at its centre; then the world runs past the review (the NPCs, the population and the review read
    // no law and no grade)
    expect(await both('invent', { key: 'triple', name: 'Triple', place: 'centre', inputs: { grain: '24' }, outputs: { tools: '3' }, steps: [{ kind: 'use', def: h.toolmaker, times: '3' }] })).toMatchObject({ code: 'ACCEPTED', invention: inventionIdOf('pA', 'triple') });
    const teach = (def: string): object => ({ key: `t-${def.slice(2, 6)}`, parties: [A, B], acceptBy: '500', terms: [{ kind: 'teach', from: A, to: B, def, after: '0', spec: null }] });
    expect(await both('offer_contract', teach(h.toolmaker))).toMatchObject({ code: 'ACCEPTED' });
    expect(await both('offer_contract', teach(nowhere))).toMatchObject({ code: 'ACCEPTED' });
    expect(await both('act', { command: { schema: 'command-v1', key: 'w3', actor: B, expiresTick: '500', plan: [{ after: '0', ops: [{ kind: 'ASSAY' }] }] } })).toMatchObject({ code: 'ACCEPTED' });
    expect(await both('forget', { key: 'x1', def: h.toolmaker })).toEqual(NA);
    expect(await both('forget', { key: 'x2', def: nowhere })).toEqual(NA);
    // (a finding of pB's that pA has not: the same observation is the same findingId for both)
    const pbFinding = h.state.findingIdsOf(B).find((id) => !h.state.findingIdsOf(A).includes(id))!;
    expect(pbFinding).toBeDefined();
    expect(await both('forget', { key: 'x3', finding: pbFinding })).toEqual(NA);
    one.link.advance(10);
    two.link.advance(10);
    await reads();
    const rejected = (await both('get_research'))['decided'] as { name: string; status: string; reasons: unknown }[];
    expect(rejected.find((i) => i.name === 'Triple')).toMatchObject({ status: 'rejected', reasons: [{ code: 'UNKNOWN_DEF', step: '0', detail: null }] });
    // last, pA's own research (no tick after it: what pA's experiment would show depends on the laws, as it should)
    expect(await both('act', { command: { schema: 'command-v1', key: 'w1', actor: A, expiresTick: '500', plan: [{ after: '0', ops: [{ kind: 'EXPERIMENT', method: 'heat', inputs: { grain: '2' } }] }] } })).toMatchObject({ code: 'ACCEPTED' });
    expect(await both('act', { command: { schema: 'command-v1', key: 'w2', actor: A, expiresTick: '500', plan: [{ after: '0', ops: [{ kind: 'APPLY', def: h.toolmaker }] }] } })).toMatchObject({ code: 'ACCEPTED' });
    await reads();

    // nothing pA was told names a law, a grade or a quality threshold (pA never assayed), or the Toolmaker's content
    expect(answers.length).toBeGreaterThan(60);
    for (const [name, text] of answers) {
      for (const key of ['"grade"', '"grades"', '"minGrade"', '"law"', '"laws"', 'lawPerMille', 'Toolmaker', b64('Toolmaker'), '"inventor":"n/1/0"']) expect(text, `${name}: ${key}`).not.toContain(key);
    }
    // and the worlds do differ where pA cannot look
    expect(canonicalize(researchOf(other, 'pB', B) as never)).not.toBe(canonicalize(researchOf(h.state, 'pB', B) as never));
    expect(definitionOf(two.link.state, 'pB', h.toolmaker)).toEqual(NA); // (pB forgot it in the other world)
  });
});
