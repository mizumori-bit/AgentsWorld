// phase3-rules-m3 §15, as properties of random histories of experiments, moves, purchases of ore and wood,
// inventions (sound ones built from a body's own findings and definitions, and broken ones), APPLYs, forgets,
// teach contracts and ticks among four bodies of three principals, checked at every commit:
//  - the law rows and the grades of the sites never change after Genesis; every law has one output, not among its
//    inputs, no tools among its inputs, worth(outputs) <= worth(inputs), minGrade 0 at a centre;
//  - the ledger balances with the new categories (Σ balances = genesis + sources − sinks, every category);
//  - every definition has worth(outputs) <= worth(inputs), flatSteps <= maxFlatSteps, a law at its place for each
//    of its methods, and uses only definitions made before it (no cycle);
//  - no body has more than maxKnown know rows or maxFindings finding rows; a know row names an existing definition.
// And the secrecy of the review (§8.3, §15): what the review decides for a body `a` does not change when the other
// bodies' finding, invention and know rows, the definitions `a` does not know, the laws and the grades are changed
// (a's own rows and the definitions it knows kept).
import { canonicalize } from '@mw/canon';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_FINDINGS,
  MAX_FLAT_STEPS,
  MAX_KNOWN,
  METHODS,
  PLACE_KINDS,
  WORTH,
  accept,
  contractIdOf,
  defIdOf,
  genesis,
  inventionIdOf,
  makeWorldEnv,
  reviewOf,
  testRegistry,
  tick,
  tickR14Naive,
  worthOf,
} from '../src/index.ts';
import type { Bag, CommitBundle, DefRow, DefStep, InventionRow, Material, StateDraft, WorldState } from '../src/index.ts';
import { researchPhase } from '../src/r14/research.ts';
import { G2_SEED, M_PARAMS, g2With } from './g2-helpers.ts';
import { fcParams } from './history.ts';

vi.setConfig({ testTimeout: 600_000 });

const BODIES = ['n/0/0', 'n/0/1', 'n/1/0', 'n/2/0'] as const;
const OWNER: Readonly<Record<string, string>> = { 'n/0/0': 'pA', 'n/0/1': 'pA', 'n/1/0': 'pB', 'n/2/0': 'pC' };
// short reviews, plenty of grain and coin, the fixture's markets (to buy ore and wood)
const PARAMS = g2With({ start: { coin: '300', grain: '120', toolsEvery: '2' }, research: { reviewTicks: '2', reviewPerStep: '1' }, laws: { fatigueMax: '40' } }, M_PARAMS);
const MATS = ['grain', 'ore', 'wood'] as const;
const DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

type Action =
  | { t: 'exp'; by: number; m: number; lawful: boolean; k: number; extra: number; q: number }
  | { t: 'move'; by: number; dir: number }
  | { t: 'buy'; by: number; r: number; q: number }
  | { t: 'invent'; by: number; picks: number[]; flaw: number; place: number }
  | { t: 'apply'; by: number; pick: number }
  | { t: 'forget'; by: number; pick: number; def: boolean }
  | { t: 'teach'; from: number; to: number; pick: number; after: number; spec: boolean }
  | { t: 'tick'; n: number };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ t: fc.constant('exp' as const), by: fc.nat(3), m: fc.nat(3), lawful: fc.boolean(), k: fc.integer({ min: 1, max: 2 }), extra: fc.nat(3), q: fc.integer({ min: 1, max: 16 }) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('move' as const), by: fc.nat(3), dir: fc.nat(3) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('buy' as const), by: fc.nat(3), r: fc.nat(1), q: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('invent' as const), by: fc.nat(3), picks: fc.array(fc.nat(40), { minLength: 1, maxLength: 3 }), flaw: fc.nat(9), place: fc.nat(3) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('apply' as const), by: fc.nat(3), pick: fc.nat(20) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('forget' as const), by: fc.nat(3), pick: fc.nat(20), def: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('teach' as const), from: fc.nat(3), to: fc.nat(3), pick: fc.nat(20), after: fc.nat(2), spec: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('tick' as const), n: fc.integer({ min: 1, max: 4 }) }) },
);

const add = (into: Map<string, bigint>, bag: Bag, times: bigint, sign: bigint): void => {
  for (const [r, q] of Object.entries(bag)) into.set(r, (into.get(r) ?? 0n) + sign * times * BigInt(q));
};
const bagOf = (m: Map<string, bigint>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const r of ['grain', 'ore', 'tools', 'wood']) {
    const v = m.get(r) ?? 0n;
    if (v > 0n) out[r] = v.toString();
  }
  return out;
};

/** The place kind of a body (§5), as the test sees it. */
function placeKindOf(s: WorldState, body: string): string | null {
  const b = s.get('body', body);
  if (b === undefined) return null;
  if (s.rows('settlement').some((st) => st.x === b.x && st.y === b.y)) return 'centre';
  return s.get('site', `${b.x},${b.y}`)?.kind ?? null;
}

/**
 * A proposal of body `by` built from its own findings and definitions (picked by `picks`): inputs Σ need, outputs
 * what is left, so that the flow holds; `flaw` breaks it now and then (a stranger's finding, an unknown definition,
 * another place, too little in, a wrong result).
 */
function proposalOf(s: WorldState, by: string, picks: readonly number[], flaw: number, placePick: number): { place: string; inputs: Bag; outputs: Bag; steps: DefStep[] } | null {
  const findings = s.findingIdsOf(by).flatMap((id) => s.get('finding', [by, id]) ?? []);
  const known = s.knownDefIdsOf(by).flatMap((id) => s.get('def', id) ?? []);
  const options: { place: string; step: DefStep; need: Bag; make: Bag; times: bigint }[] = [
    ...findings.map((f) => ({ place: f.place, step: { kind: 'method' as const, method: f.method, inputs: f.inputs, outputs: f.outputs }, need: f.inputs, make: f.outputs, times: 1n })),
    ...known.map((d) => ({ place: d.place, step: { kind: 'use' as const, def: d.defId, times: '1' }, need: d.inputs, make: d.outputs, times: 1n })),
  ];
  if (options.length === 0) return null;
  // flaw 6: a definition the body knows, at another kind of place (PLACE)
  const uses = options.filter((o) => o.step.kind === 'use');
  const first = flaw === 6 && uses.length > 0 ? uses[(picks[0] ?? 0) % uses.length]! : options[(picks[0] ?? 0) % options.length]!;
  const other = PLACE_KINDS[(PLACE_KINDS.indexOf(first.place as (typeof PLACE_KINDS)[number]) + 1 + (placePick % 3)) % 4]!;
  const place = flaw === 1 || (flaw === 6 && uses.length > 0) ? other : first.place;
  const chosen = picks.map((p) => options[p % options.length]!).filter((o) => o.place === first.place || flaw === 2);
  const need = new Map<string, bigint>();
  const pool = new Map<string, bigint>();
  for (const o of chosen) add(need, o.need, o.times, 1n);
  for (const o of chosen) {
    add(pool, o.need, o.times, -1n);
    add(pool, o.make, o.times, 1n);
  }
  const inputs = bagOf(need);
  for (const [r, v] of need) pool.set(r, (pool.get(r) ?? 0n) + v);
  const outputs = bagOf(pool);
  if (flaw === 3 && Object.keys(inputs).length > 0) {
    const r = Object.keys(inputs)[0]!;
    if (BigInt(inputs[r]!) > 1n) inputs[r] = (BigInt(inputs[r]!) - 1n).toString();
  }
  if (flaw === 4) outputs['grain'] = ((BigInt(outputs['grain'] ?? '0')) + 1n).toString();
  const steps = chosen.map((o) => o.step);
  if (flaw === 5) steps.push({ kind: 'use', def: `d/${'0'.repeat(23)}1`, times: '1' });
  if (Object.keys(inputs).length === 0 || Object.keys(outputs).length === 0 || steps.length === 0) return null;
  return { place, inputs, outputs, steps };
}

type Seen = Set<string>;

type Tick = (state: WorldState, env: ReturnType<typeof makeWorldEnv>) => { state: WorldState; commit: CommitBundle };

/** Run a random history; `onCommit` sees every commit. */
function drive(actions: readonly Action[], onCommit: (before: WorldState, after: WorldState, commit: CommitBundle) => void, seen: Seen, tickFn: Tick = tick): WorldState {
  const env = makeWorldEnv(G2_SEED, PARAMS, testRegistry());
  let state = genesis(env).state;
  let keys = 0;
  const step = (next: { state: WorldState; commit: CommitBundle }): void => {
    onCommit(state, next.state, next.commit);
    state = next.state;
  };
  const send = (as: string, body: object): string => {
    const r = accept(state, env, as, JSON.stringify(body));
    if (r.code === 'ACCEPTED') step(r);
    return r.code;
  };
  const command = (by: string, ops: object[]): string => {
    keys += 1;
    const E = BigInt(state.head().tick) + 1n;
    return send(OWNER[by]!, { schema: 'command-v1', key: `k${String(keys)}`, actor: by, expiresTick: (E + 12n).toString(), plan: [{ after: '0', ops }] });
  };
  for (const a of actions) {
    switch (a.t) {
      case 'exp': {
        const by = BODIES[a.by]!;
        const method = METHODS[a.m]!;
        const kind = placeKindOf(state, by);
        const law = kind === null ? undefined : state.get('law', [method, kind]);
        const inputs: Record<string, string> = {};
        if (a.lawful && law !== undefined) {
          for (const [r, q] of Object.entries(law.inputs)) inputs[r] = (BigInt(q) * BigInt(a.k)).toString();
          if (a.extra === 0) inputs['grain'] = (BigInt(inputs['grain'] ?? '0') + 1n).toString();
          if (a.extra === 1) {
            const r = Object.keys(inputs)[0]!;
            if (BigInt(inputs[r]!) > 1n) inputs[r] = (BigInt(inputs[r]!) - 1n).toString();
          }
        } else inputs[MATS[a.extra % 3]!] = String(a.q);
        for (const r of Object.keys(inputs)) if (BigInt(inputs[r]!) > 16n) inputs[r] = '16';
        command(by, [{ kind: 'EXPERIMENT', method, inputs }]);
        break;
      }
      case 'move': {
        const by = BODIES[a.by]!;
        const b = state.get('body', by)!;
        const [dx, dy] = DIRS[a.dir]!;
        command(by, [{ kind: 'MOVE', toX: String(Number(b.x) + dx), toY: String(Number(b.y) + dy) }]);
        break;
      }
      case 'buy':
        command(BODIES[a.by]!, [{ kind: 'BUY', resource: a.r === 0 ? 'ore' : 'wood', qty: String(a.q) }]);
        break;
      case 'invent': {
        const by = BODIES[a.by]!;
        const q = proposalOf(state, by, a.picks, a.flaw, a.place);
        if (q === null) break;
        step(tickFn(state, env));
        keys += 1;
        const code = send(OWNER[by]!, { schema: 'invent-v1', key: `i${String(keys)}`, actor: by, nameB64: 'SWRlYQ==', ...q });
        seen.add(`invent:${code}`);
        break;
      }
      case 'apply': {
        const by = BODIES[a.by]!;
        const known = state.knownDefIdsOf(by);
        const def = known.length > 0 && a.pick % 5 !== 0 ? known[a.pick % known.length]! : (state.rows('def')[a.pick % Math.max(1, state.size('def'))]?.defId ?? `d/${'0'.repeat(24)}`);
        command(by, [{ kind: 'APPLY', def }]);
        break;
      }
      case 'forget': {
        const by = BODIES[a.by]!;
        const ids = a.def ? state.knownDefIdsOf(by) : state.findingIdsOf(by);
        const id = ids[a.pick % Math.max(1, ids.length)];
        if (id === undefined) break;
        keys += 1;
        send(OWNER[by]!, { schema: 'forget-v1', key: `f${String(keys)}`, actor: by, def: a.def ? id : null, finding: a.def ? null : id });
        break;
      }
      case 'teach': {
        // mostly a body that knows something teaches
        const knowers = BODIES.filter((b) => state.knownDefIdsOf(b).length > 0);
        const from = knowers.length > 0 && a.pick % 4 !== 0 ? knowers[a.from % knowers.length]! : BODIES[a.from]!;
        const to = BODIES[a.to]!;
        if (from === to) break;
        const known = state.knownDefIdsOf(from);
        const def = known.length > 0 && a.pick % 4 !== 0 ? known[a.pick % known.length]! : (state.rows('def')[a.pick % Math.max(1, state.size('def'))]?.defId ?? `d/${'0'.repeat(24)}`);
        const row = state.get('def', def);
        const spec = a.spec && row !== undefined ? { place: row.place, inputs: row.inputs, outputs: row.outputs } : null;
        keys += 1;
        const key = `c${String(keys)}`;
        const terms = [{ kind: 'teach', from, to, def, after: String(a.after), spec }];
        // a fresh tick, so that the admissions of the tick leave room for the offer and its acceptance
        step(tickFn(state, env));
        if (send(OWNER[from]!, { schema: 'contract-v1', key, actor: from, parties: [from, to], acceptBy: (BigInt(state.head().tick) + 20n).toString(), terms }) !== 'ACCEPTED') break;
        send(OWNER[to]!, { schema: 'accept-v1', key: `${key}a`, actor: to, contract: contractIdOf(OWNER[from]!, key) });
        break;
      }
      case 'tick':
        for (let i = 0; i < a.n; i++) step(tickFn(state, env));
        break;
    }
  }
  for (let i = 0; i < 12; i++) step(tickFn(state, env));
  return state;
}

const lawsOf = (s: WorldState): string => canonicalize(s.rows('law'));
const gradesOf = (s: WorldState): string => canonicalize(s.rows('site').map((r) => [r.x, r.y, r.grade]));

/** §15 after one commit. */
function check(genesisLaws: string, genesisGrades: string, after: WorldState, commit: CommitBundle, seen: Seen): void {
  expect(lawsOf(after)).toBe(genesisLaws);
  expect(gradesOf(after)).toBe(genesisGrades);
  // the ledger, every category
  for (const l of after.rows('ledger')) {
    const total = after.rows('balance').filter((b) => b.resource === l.resource).reduce((a, b) => a + BigInt(b.qty), 0n);
    const sum = (o: Record<string, string>): bigint => Object.values(o).reduce((a, v) => a + BigInt(v), 0n);
    expect(Object.keys(l.sources).sort()).toEqual(['craft', 'harvest', 'transform']);
    expect(Object.keys(l.sinks).sort()).toEqual(['build', 'craft', 'eat', 'experiment', 'transform', 'wear']);
    expect(total, l.resource).toBe(BigInt(l.genesis) + sum(l.sources) - sum(l.sinks));
  }
  // definitions
  const defs = new Map(after.rows('def').map((d) => [d.defId, d]));
  for (const d of defs.values()) {
    expect(worthOf(d.outputs) <= worthOf(d.inputs), `${d.defId} makes worth`).toBe(true);
    expect(BigInt(d.flatSteps) <= MAX_FLAT_STEPS).toBe(true);
    for (const m of d.methods) expect(after.get('law', [m, d.place]), `${d.defId}: no law ${m},${d.place}`).toBeDefined();
    for (const s of d.steps) {
      if (s.kind !== 'use') continue;
      const used = defs.get(s.def);
      expect(used, `${d.defId} uses a missing ${s.def}`).toBeDefined();
      expect(BigInt(used!.createdTick) <= BigInt(d.createdTick)).toBe(true);
      seen.add('def:uses');
    }
  }
  // no cycle among the uses
  const state = new Map<string, 'open' | 'done'>();
  const visit = (id: string): void => {
    expect(state.get(id), `a cycle through ${id}`).not.toBe('open');
    if (state.get(id) === 'done') return;
    state.set(id, 'open');
    for (const s of defs.get(id)?.steps ?? []) if (s.kind === 'use') visit(s.def);
    state.set(id, 'done');
  };
  for (const id of defs.keys()) visit(id);
  // knowledge limits
  for (const b of BODIES) {
    expect(BigInt(after.knownDefIdsOf(b).length) <= MAX_KNOWN).toBe(true);
    expect(BigInt(after.findingIdsOf(b).length) <= MAX_FINDINGS).toBe(true);
  }
  for (const k of after.rows('know')) expect(defs.has(k.defId), `know ${k.actorId} ${k.defId}`).toBe(true);
  // what happened
  for (const ch of commit.record.control) {
    if (ch.table === 'invention' && ch.after !== null) {
      const inv = ch.after as unknown as InventionRow;
      seen.add(`invention:${inv.status}`);
      for (const r of inv.reasons) seen.add(`reason:${r.code}`);
    }
    if (ch.table === 'know' && ch.after !== null) seen.add(`know:${(ch.after as { via: string }).via}`);
    if (ch.table === 'exp' && ch.after?.['kind'] === 'research' && ch.after['event'] === 'observed') seen.add(`outcome:${(ch.after['detail'] as { outcome: string }).outcome}`);
  }
  for (const e of commit.record.executed) if (e.reason !== null) seen.add(`op:${e.reason}`);
  for (const ch of commit.record.control) if (ch.table === 'contract' && ch.after !== null) seen.add(`contract:${(ch.after as { status: string }).status}`);
  for (const d of commit.deltas) for (const ch of d.changes) if (ch.table === 'ledger' && ch.after !== null && canonicalize((ch.after as { sources: unknown }).sources) !== canonicalize((ch.before as { sources: unknown } | null)?.sources ?? null)) seen.add('ledger:source');
}

describe('phase3-rules-m3 §15: laws and inventions in random histories', () => {
  it('property (phase3-rules-m1b §7 pattern): with teach terms, the scheduled contract phase gives the same history as the letter of §5', () => {
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 30, maxLength: 70 }), (actions) => {
        const heads = (fn: Tick): string[] => {
          const out: string[] = [];
          drive(actions, (_b, a) => out.push(a.logHead), new Set(), fn);
          return out;
        };
        expect(heads(tick)).toEqual(heads(tickR14Naive));
      }),
      fcParams(15),
    );
  });

  it('the laws of Genesis have the properties of §4.2', () => {
    for (let s = 1; s <= 9; s++) {
      const seed = '0'.repeat(63) + String(s);
      const state = genesis(makeWorldEnv(seed, PARAMS, testRegistry())).state;
      for (const l of state.rows('law')) {
        const outs = Object.keys(l.outputs);
        expect(outs).toHaveLength(1);
        expect(Object.keys(l.inputs)).not.toContain(outs[0]);
        expect(Object.keys(l.inputs)).not.toContain('tools');
        expect(worthOf(l.outputs) <= worthOf(l.inputs)).toBe(true);
        for (const q of Object.values(l.inputs)) expect(BigInt(q) <= BigInt(PARAMS.research.maxLawQty)).toBe(true);
        if (l.place === 'centre') expect(l.minGrade).toBe('0');
        expect(BigInt(l.minGrade) < 10n).toBe(true);
        expect(WORTH[outs[0] as Material]).toBeDefined();
      }
      for (const site of state.rows('site')) expect(BigInt(site.grade) < 10n).toBe(true);
    }
  });

  it('property: laws and grades fixed; the ledger balances; definitions lose worth, stay small, rest on laws, never loop; knowledge within its limits', () => {
    const seen: Seen = new Set();
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 30, maxLength: 90 }), (actions) => {
        const env = makeWorldEnv(G2_SEED, PARAMS, testRegistry());
        const g = genesis(env).state;
        const laws = lawsOf(g);
        const grades = gradesOf(g);
        const state = drive(actions, (_b, a, c) => {
          check(laws, grades, a, c, seen);
        }, seen);
        state.assertIndexesConsistent();
      }),
      { seed: 3, ...fcParams(40) },
    );
    const want = [
      'outcome:none',
      'outcome:partial',
      'outcome:complete',
      'invention:accepted',
      'invention:rejected',
      'reason:NO_EVIDENCE',
      'reason:UNKNOWN_DEF',
      'reason:FLOW_SHORT',
      'reason:FLOW_END',
      'reason:DUPLICATE',
      'reason:PLACE',
      'know:invented',
      'know:taught',
      'contract:completed',
      'def:uses',
      'ledger:source',
      'op:INSUFFICIENT',
    ];
    for (const outcome of want) expect([...seen].sort().join(' '), outcome).toContain(outcome);
  });
});

// ---------------------------------------------------------------------------
// The secrecy differential test (§8.3, §15)
// ---------------------------------------------------------------------------

/** A small deterministic generator for the perturbations. */
function prng(seed: number): () => number {
  let x = (seed >>> 0) + 0x9e3779b9;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

/**
 * `state` with everything the review of body `a` must not read changed at random: the other bodies' finding,
 * invention and know rows, the definitions `a` does not know (and new ones), the laws and the site grades.
 */
function perturbed(state: WorldState, a: string, seed: number): WorldState {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T | undefined => xs[Math.floor(rnd() * xs.length)];
  const d = state.edit();
  const mine = new Set(state.knownDefIdsOf(a));
  const others = BODIES.filter((b) => b !== a);
  // the other bodies' findings: some dropped, some changed, a's own copied to them
  for (const b of others) {
    for (const id of state.findingIdsOf(b)) {
      const f = state.get('finding', [b, id])!;
      if (rnd() < 0.4) d.delete('finding', [b, id]);
      else if (rnd() < 0.5) d.put('finding', [b, id], { ...f, outputs: { ...f.outputs, grain: String(1 + Math.floor(rnd() * 9)) } });
    }
    for (const id of state.findingIdsOf(a)) if (rnd() < 0.5) d.put('finding', [b, id], { ...state.get('finding', [a, id])!, actorId: b });
  }
  // the other bodies' know rows and inventions
  const allDefs = state.rows('def').map((x) => x.defId);
  for (const b of others) {
    for (const id of state.knownDefIdsOf(b)) if (rnd() < 0.4) d.delete('know', [b, id]);
    for (const id of allDefs) if (rnd() < 0.3) d.put('know', [b, id], { actorId: b, defId: id, tick: '0', via: 'taught', contract: null });
    for (const id of state.inventionIdsOf(b)) {
      const inv = state.get('invention', id)!;
      if (rnd() < 0.5) d.put('invention', id, { ...inv, inputs: { grain: String(1 + Math.floor(rnd() * 20)) }, reasons: [] });
    }
  }
  // the definitions a does not know, and new ones
  const methods = [...METHODS];
  for (const id of allDefs) {
    if (mine.has(id)) continue;
    const def = state.get('def', id)!;
    d.put('def', id, {
      ...def,
      inputs: { grain: String(1 + Math.floor(rnd() * 50)) },
      outputs: rnd() < 0.5 ? def.outputs : { ore: String(1 + Math.floor(rnd() * 5)) },
      flatSteps: String(1 + Math.floor(rnd() * 64)),
      methods: [pick(methods)!],
      place: pick(PLACE_KINDS)!,
    });
  }
  for (let i = 0; i < 3; i++) {
    const id = `d/${String(i).padStart(24, 'f')}`;
    const base: DefRow = { defId: id, inventor: pick(others)!, nameB64: 'eA==', place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [{ kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } }], methods: ['grind'], flatSteps: '1', createdTick: '0', invention: `i/${id.slice(2)}` };
    d.put('def', id, base);
  }
  // the laws and the grades
  for (const l of state.rows('law')) {
    if (rnd() < 0.3) d.delete('law', [l.method, l.place]);
    else d.put('law', [l.method, l.place], { ...l, minGrade: String(Math.floor(rnd() * 10)), inputs: { grain: String(1 + Math.floor(rnd() * 12)) } });
  }
  for (const m of METHODS) for (const k of PLACE_KINDS) if (state.get('law', [m, k]) === undefined && rnd() < 0.3) d.put('law', [m, k], { method: m, place: k, inputs: { wood: '2' }, outputs: { grain: '1' }, minGrade: '0' });
  for (const site of state.rows('site')) if (rnd() < 0.5) d.put('site', `${site.x},${site.y}`, { ...site, grade: String(Math.floor(rnd() * 10)) });
  return d.build();
}

/** Proposals of body `a` to review: its own invention rows, and one built from its findings and definitions. */
function proposalsOf(state: WorldState, a: string, seed: number): { place: string; inputs: Bag; outputs: Bag; steps: readonly DefStep[] }[] {
  const out: { place: string; inputs: Bag; outputs: Bag; steps: readonly DefStep[] }[] = state.inventionIdsOf(a).map((id) => state.get('invention', id)!);
  for (let flaw = 0; flaw < 6; flaw++) {
    const q = proposalOf(state, a, [seed % 7, (seed >> 3) % 11, (seed >> 6) % 13], flaw, seed % 4);
    if (q !== null) out.push(q);
  }
  return out;
}

/** The outcome of the research phase for a's proposals under review, when every one of them is due now. */
function phaseOutcome(state: WorldState, a: string): string {
  const d: StateDraft = state.edit();
  const due = d.inventionIdsOf(a, true);
  if (due.length === 0) return '';
  const T = due.reduce((m, id) => (BigInt(d.get('invention', id)!.decideTick) > m ? BigInt(d.get('invention', id)!.decideTick) : m), BigInt(state.head().tick) + 1n);
  researchPhase(d, makeWorldEnv(G2_SEED, PARAMS, testRegistry()) as never, T);
  return canonicalize(due.map((id) => {
    const inv: InventionRow = d.get('invention', id)!;
    return [id, inv.status, inv.reasons, inv.def];
  }));
}

describe('phase3-rules-m3 §8.3, §15: the review reads nothing but the body’s own knowledge', () => {
  it('property: the outcome for `a` is the same when other bodies’ rows, definitions `a` does not know, the laws and the grades are perturbed', () => {
    let compared = 0;
    let accepted = 0;
    const seen: Seen = new Set();
    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 20, maxLength: 60 }), fc.integer({ min: 0, max: 1_000_000 }), (actions, seed) => {
        // stop before the last ticks so that some proposals are still under review
        const state = drive(actions, () => undefined, seen);
        for (const a of BODIES) {
          const other = perturbed(state, a, seed);
          for (const q of proposalsOf(state, a, seed)) {
            const r = reviewOf(state, a, q);
            expect(reviewOf(other, a, q), `${a}: ${canonicalize(q)}`).toEqual(r);
            compared += 1;
            if (r.length === 0) accepted += 1;
          }
          expect(phaseOutcome(other, a)).toBe(phaseOutcome(state, a));
        }
      }),
      { seed: 5, ...fcParams(25) },
    );
    expect(compared).toBeGreaterThan(100);
    expect(accepted).toBeGreaterThan(10);
  });

  it('a definition built on one the body does not know: changing the unknown one changes nothing (flatSteps of the known row, never of what it uses)', () => {
    // hand-built: Y (grind, centre) is unknown to a; X = 2 × Y was taught to a; a proposes 1 × X, 2 × X and 1 × Y
    const env = makeWorldEnv(G2_SEED, PARAMS, testRegistry());
    const g = genesis(env).state;
    const a = 'n/0/0';
    const Y: DefRow = {
      defId: `d/${'1'.repeat(24)}`,
      inventor: 'n/1/0',
      nameB64: 'WQ==',
      place: 'centre',
      inputs: { grain: '9' },
      outputs: { ore: '2' },
      steps: [{ kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } }],
      methods: ['grind'],
      flatSteps: '1',
      createdTick: '1',
      invention: `i/${'1'.repeat(24)}`,
    };
    const X: DefRow = { ...Y, defId: `d/${'2'.repeat(24)}`, nameB64: 'WA==', inputs: { grain: '18' }, outputs: { ore: '4' }, steps: [{ kind: 'use', def: Y.defId, times: '2' }], flatSteps: '40', createdTick: '2', invention: `i/${'2'.repeat(24)}` };
    const d = g.edit();
    d.put('def', Y.defId, Y);
    d.put('def', X.defId, X);
    d.put('know', [a, X.defId], { actorId: a, defId: X.defId, tick: '3', via: 'taught', contract: null });
    d.put('know', ['n/1/0', Y.defId], { actorId: 'n/1/0', defId: Y.defId, tick: '1', via: 'invented', contract: null });
    const state = d.build();
    const once = { place: 'centre', inputs: { grain: '18' }, outputs: { ore: '4' }, steps: [{ kind: 'use' as const, def: X.defId, times: '1' }] };
    const twice = { place: 'centre', inputs: { grain: '36' }, outputs: { ore: '8' }, steps: [{ kind: 'use' as const, def: X.defId, times: '2' }] };
    const nested = { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [{ kind: 'use' as const, def: Y.defId, times: '1' }] };
    expect(reviewOf(state, a, once)).toEqual([]);
    expect(reviewOf(state, a, twice)).toEqual([{ code: 'TOO_COMPLEX', step: null, detail: null }]); // 2 × 40 > 64
    expect(reviewOf(state, a, nested)).toEqual([{ code: 'UNKNOWN_DEF', step: '0', detail: null }]);
    for (let seed = 0; seed < 20; seed++) {
      const other = perturbed(state, a, seed);
      expect(other.get('def', Y.defId)).not.toEqual(Y);
      for (const q of [once, twice, nested]) expect(reviewOf(other, a, q)).toEqual(reviewOf(state, a, q));
    }
  });

  it('defIdOf is not a secret channel: ids are made from the principal and key only', () => {
    expect(defIdOf(inventionIdOf('pA', 'x'))).toBe(defIdOf(inventionIdOf('pA', 'x')));
    expect(defIdOf(inventionIdOf('pA', 'x'))).not.toBe(defIdOf(inventionIdOf('pB', 'x')));
  });
});
