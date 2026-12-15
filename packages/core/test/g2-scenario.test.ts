// The scenario runner on g2 (phase1-rules-m1 §8): the genesis additions, the
// two-level balances, ledger / sites / vital, and the genesis-failure form.
import { describe, expect, it } from 'vitest';
import { RULES_R14V2_DIGEST, runScenario } from '../src/index.ts';
import type { G2ScenarioOutput, ScenarioGenesisFailure } from '../src/index.ts';
import { G2World, G2_CENTRES, G2_PARAMS, G2_SEED, GEN_G2, RULES_R14, T_PARAMS, g2Command, g2Stage, g2With, indepDraw64, indepLaws, indepLayout, movesAlong, nearestSite, work } from './g2-helpers.ts';
import { G1_PARAMS, G1_SEED, indepH } from './helpers.ts';

/** The field next to the centre of s/0 on the G2 map. */
const FIELD = nearestSite(new G2World(T_PARAMS).genesisState, G2_CENTRES[0]!, 's/0', 'field');

const run = (doc: object): unknown => JSON.parse(JSON.stringify(runScenario(JSON.parse(JSON.stringify(doc)))));

describe('g2 golden format', () => {
  it('genesis: the six digests plus cells (terrain initials by row) and settlements (centres in order)', () => {
    const out = run({ name: 'g2-x', seed: G2_SEED, params: G2_PARAMS, steps: [] }) as G2ScenarioOutput;
    const layout = indepLayout(G2_SEED, G2_PARAMS);
    if (layout === 'settlements') throw new Error('G2 places its settlements');
    // phase3-rules-m3 §14: laws and grades after the settlements
    expect(Object.keys(out.genesis)).toEqual(['genDigest', 'rulesDigest', 'paramsDigest', 'stateRoot', 'controlRoot', 'logHead', 'cells', 'settlements', 'laws', 'grades']);
    const laws = indepLaws(G2_SEED, G2_PARAMS);
    expect(out.genesis.laws).toEqual(Object.fromEntries(laws));
    expect(Object.keys(out.genesis.grades).sort()).toEqual(Object.keys(out.final.sites).length === 0 ? Object.keys(out.genesis.grades).sort() : []);
    expect(Object.keys(out.genesis.grades)).toHaveLength(new G2World(G2_PARAMS).genesisState.size('site'));
    for (const [key, grade] of Object.entries(out.genesis.grades)) expect(grade).toBe(String(indepDraw64(G2_SEED, 'grade', key) % 10n));
    expect(out.genesis).toMatchObject({ genDigest: GEN_G2, rulesDigest: RULES_R14, paramsDigest: indepH('params-v1', G2_PARAMS) });
    expect(out.genesis.cells).toEqual(layout.rows);
    expect(out.genesis.settlements).toEqual(layout.centres.map(([x, y]) => [String(x), String(y)]));
    expect(out.steps).toEqual([]);
    // final: every actor with all five resources; full ledger rows; no site acted on; every person's vital
    expect(Object.keys(out.final)).toEqual(['balances', 'bodies', 'orders', 'receipts', 'ledger', 'sites', 'vital', 'npc', 'mind', 'settlements', 'markets', 'beliefs', 'population', 'boards', 'muses', 'exp', 'contracts', 'orgs', 'proposals', 'findings', 'inventions', 'defs', 'knows']);
    expect(out.final.contracts).toEqual({}); // phase3-rules-m1 §12: the contract table, empty at genesis
    expect([out.final.orgs, out.final.proposals]).toEqual([{}, {}]); // phase3-rules-m2: the org and proposal tables
    // phase3-rules-m3 §14: findings, inventions, defs, knows (empty at genesis)
    expect([out.final.findings, out.final.inventions, out.final.defs, out.final.knows]).toEqual([{}, {}, {}, {}]);
    // phase1-rules-m4 §9: every population row whole, by settlement; the boards (none before the first rumour)
    expect(out.final.population['s/1']).toEqual({ settlementId: 's/1', count: '100', hungerDays: '0', birthAcc: '0', toolAcc: '0', births: '0', deaths: '0', migratedIn: '0', migratedOut: '0', incarnated: '0' });
    expect(Object.keys(out.final.population)).toEqual(['s/0', 's/1', 's/2']);
    expect(out.final.boards).toEqual({});
    // phase2-rules-m1 §10: the muse row of every external body; no experience yet (a body without items has no entry)
    const attention = { contract: 'notify', daily: 'low', heard: 'notify', hungerWake: '3', org: 'notify', orderDone: 'notify', orderFailed: 'wake', research: 'notify', routineStopped: 'wake' };
    expect(out.final.muses).toEqual({
      'n/0/0': { actorId: 'n/0/0', owner: 'pA', expSeq: '0', routine: null, attention },
      'n/1/0': { actorId: 'n/1/0', owner: 'pB', expSeq: '0', routine: null, attention },
    });
    expect(out.final.exp).toEqual({});
    // phase1-rules-m3 §8: prices by settlement; beliefs by actor, then settlement (the home market of every internal NPC)
    expect(out.final.markets['s/1']).toEqual({ prices: { grain: '2', ore: '6', tools: '30', wood: '4' } });
    expect(Object.keys(out.final.beliefs)).toHaveLength(22);
    expect(out.final.beliefs['n/2/3']).toEqual({ 's/2': { prices: { grain: '2', ore: '6', tools: '30', wood: '4' }, seenAt: '0', x: out.genesis.settlements[2]![0], y: out.genesis.settlements[2]![1] } });
    expect(Object.keys(out.final.npc)).toHaveLength(24);
    expect(out.final.npc['n/0/0']).toMatchObject({ home: 's/0', controller: 'external' });
    expect(out.final.npc['n/0/1']).toMatchObject({ home: 's/0', controller: 'internal' });
    expect(Object.keys(out.final.npc['n/0/1']!).sort()).toEqual(['controller', 'home', 'traits']);
    expect(Object.keys(out.final.mind)).toHaveLength(22);
    expect(out.final.mind['n/0/1']).toEqual({ thinkAt: '1' });
    expect(out.final.settlements).toEqual(Object.fromEntries(layout.centres.map(([x, y], k) => [`s/${String(k)}`, { settlementId: `s/${String(k)}`, x: String(x), y: String(y), radius: '5' }])));
    expect(Object.keys(out.final.balances)).toHaveLength(27);
    expect(out.final.balances['n/0/0']).toEqual({ coin: '100', grain: '6', ore: '0', tools: '1', wood: '0' });
    expect(out.final.balances['s/2']).toEqual({ coin: '2000', grain: '40', ore: '10', tools: '4', wood: '20' }); // stock = target (phase1-rules-m3 §11)
    expect(out.final.ledger['grain']).toEqual({ resource: 'grain', genesis: '264', sources: { craft: '0', harvest: '0', transform: '0' }, sinks: { craft: '0', eat: '0', wear: '0', build: '0', experiment: '0', transform: '0' } });
    expect(out.final.sites).toEqual({});
    expect(Object.keys(out.final.vital)).toHaveLength(24);
    expect(out.final.vital['n/2/7']).toEqual({ fatigue: '0', hunger: '0', toolWear: '0' });
    expect(Object.keys(out.final.bodies)).toHaveLength(24);
    expect(out.final.orders).toEqual({});
    expect(out.final.receipts).toEqual({});
  });

  it('a run: steps as in profile §10, sites only where acted on, vital and ledger after the daily job', () => {
    const steps = [
      // r14: the step at T = 1, the work ticksPerStep (2) later, at T = 3, still day 0 (phase2-rules-m3 §3.4)
      { op: 'accept', as: 'pA', payload: g2Command('k1', 'n/0/0', 9, g2Stage(0, ...movesAlong(FIELD.path)), g2Stage(2, work(FIELD.key))) },
      { op: 'accept', as: 'pA', payload: g2Command('k2', 'n/0/0', 9, g2Stage(0, work('0,0'))) },
      { op: 'switchRules', rules: RULES_R14V2_DIGEST },
      { op: 'tick', count: '4' },
    ];
    const out = run({ name: 'g2-run', seed: G2_SEED, params: T_PARAMS, steps }) as G2ScenarioOutput;
    expect(out.steps.map((s) => s.code)).toEqual(['ACCEPTED', 'ACCEPTED', 'NOT_QUIESCENT', 'TICKED', 'TICKED', 'TICKED', 'TICKED']);
    expect(out.final.sites).toEqual({ [FIELD.key]: { stock: '0', asOfDay: '0' } });
    expect(out.final.orders).toEqual({
      'o/1': { status: 'completed', pc: '2', reason: null },
      'o/2': { status: 'failed', pc: '0', reason: 'NOT_AVAILABLE' },
    });
    expect(out.final.balances['n/0/0']).toMatchObject({ grain: '4' }); // 2 + 3 harvested − 1 eaten on day 1
    expect(out.final.ledger['grain']).toMatchObject({ genesis: '48', sources: { craft: '0', harvest: '3', transform: '0' }, sinks: { craft: '0', eat: '24', wear: '0', build: '0', experiment: '0', transform: '0' } });
    expect(out.final.vital['n/0/0']).toEqual({ fatigue: '0', hunger: '0', toolWear: '1' }); // the WORK tired it, the day-1 job rested it
    expect(out.final.mind).toEqual({}); // T_PARAMS: every NPC is external
    expect(out.final.receipts['pA']!['k1']).toMatchObject({ status: 'completed', deltaCount: '2' });
    const numbers = (v: unknown): number => (typeof v === 'number' ? 1 : typeof v === 'object' && v !== null ? Object.values(v).reduce((n: number, x) => n + numbers(x), 0) : 0);
    expect(numbers(out)).toBe(0); // no JSON numbers anywhere
  });

  it('a refused genesis gives only {name, genesisError, stage}', () => {
    const bad = run({ name: 'g2-bad', seed: G2_SEED, params: g2With({ settlements: { minSpacing: '10' } }), steps: [{ op: 'tick', count: '1' }] });
    expect(bad).toEqual({ name: 'g2-bad', genesisError: 'INVALID_PARAMS', stage: 'params' } satisfies ScenarioGenesisFailure);
    const crowded = g2With({ map: { width: '30', height: '30', lattice: '8' }, settlements: { count: '3', radius: '3', minSpacing: '29' } });
    expect(run({ name: 'g2-crowded', seed: G2_SEED, params: crowded, steps: [] })).toEqual({ name: 'g2-crowded', genesisError: 'INVALID_PARAMS', stage: 'settlements' });
    expect(run({ name: 'g2-seed', seed: 'zz', params: G2_PARAMS, steps: [] })).toEqual({ name: 'g2-seed', genesisError: 'INVALID_PARAMS', stage: 'params' });
  });

  it('g1 scenarios keep the profile §10 shape and still throw on invalid params', () => {
    const g1 = run({ name: 'g1', seed: G1_SEED, params: G1_PARAMS, steps: [] }) as Record<string, any>;
    expect(Object.keys(g1['genesis'] as object)).toEqual(['genDigest', 'rulesDigest', 'paramsDigest', 'stateRoot', 'controlRoot', 'logHead']);
    expect(g1['final']).toEqual({ balances: { A: '10', B: '0', G: '0' }, bodies: { A: ['0', '0'], B: ['1', '0'] }, orders: {}, receipts: {} });
    expect(() => runScenario({ name: 'x', seed: G1_SEED, params: { ...G1_PARAMS, width: '1' }, steps: [] })).toThrow(/width/);
  });
});
