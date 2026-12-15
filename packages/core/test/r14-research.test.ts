// Laws and inventions (phase3-rules-m3): the Parameters (§2), the laws and grades of Genesis (§4), the place of a
// body (§5), ASSAY, EXPERIMENT and APPLY (§6), the finding, invention, def and know rows (§7), invent-v1, the
// review and forget-v1 (§8), the research items (§9), the teach term (§10) and contract items once per body (§12).
// Most worlds here are T_PARAMS (every NPC external, short days) with the fixture's markets, so that a body can
// buy the ore and wood its experiments need; their laws are those of the G2 seed:
//   grind,centre grain 9 → ore 2; press,centre grain 8 → tools 1; press,field ore 1 → grain 1 (grade 4);
//   heat,field ore 1 + grain 1 → wood 1 (grade 5); grind,field grain 2 + wood 3 → ore 2 (grade 6); …
// and the fields of s/0 (centre 30,10) next to the centre are 30,9 (grade 5), 29,10 (grade 2), 29,9 (grade 9).
import { describe, expect, it } from 'vitest';
import {
  MAX_KNOWN,
  MAX_OPEN_INVENTIONS,
  contractIdOf,
  defIdOf,
  findingIdOf,
  genesis,
  incarnate,
  inventionIdOf,
  makeWorldEnv,
  openInventionCountOf,
  orgIdOf,
  proposalIdOf,
  reviewOf,
  testRegistry,
  validateG2Params,
} from '../src/index.ts';
import type { ContractRow, DefRow, ExpRow, InventionRow, KnowRow, WorldState } from '../src/index.ts';
import { G2World, G2_PARAMS, G2_SEED, M_PARAMS, applyOp, assayOp, experimentOp, g2Command, g2Stage, g2With, say } from './g2-helpers.ts';
import { indepH } from './helpers.ts';

const PARAMS = g2With({ start: { coin: '200', grain: '80', toolsEvery: '2' } }, M_PARAMS);
const A = 'n/0/0';
const A2 = 'n/0/1';
const B = 'n/1/0';
const NAME = Buffer.from('Ore mill').toString('base64');

type Bag = { [material: string]: string };
const mstep = (method: string, inputs: Bag, outputs: Bag): object => ({ kind: 'method', method, inputs, outputs });
const ustep = (def: string, times: number): object => ({ kind: 'use', def, times: String(times) });
const invent = (key: string, actor: string, place: string, inputs: Bag, outputs: Bag, steps: object[]): object => ({ schema: 'invent-v1', key, actor, nameB64: NAME, place, inputs, outputs, steps });
const forget = (key: string, actor: string, def: string | null, finding: string | null): object => ({ schema: 'forget-v1', key, actor, def, finding });

/** The grind mill of the centre: grain 9 → ore 2, backed by the experiment grind {grain 9}. */
const MILL = { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: [mstep('grind', { grain: '9' }, { ore: '2' })] };

const researchItems = (s: WorldState, actorId: string): ExpRow[] =>
  s
    .rows('exp')
    .filter((r) => r.actorId === actorId && r.kind === 'research')
    .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
const lastResearch = (s: WorldState, actorId: string): ExpRow | undefined => researchItems(s, actorId).at(-1);
const inventionRow = (s: WorldState, id: string): InventionRow => {
  const row = s.get('invention', id);
  if (row === undefined) throw new Error(`no invention ${id}`);
  return row;
};
const ledger = (s: WorldState, r: string): { sources: Record<string, string>; sinks: Record<string, string> } => {
  const l = s.get('ledger', r);
  if (l === undefined) throw new Error(`no ledger ${r}`);
  return l;
};
const moveTo = (key: string): { kind: 'MOVE'; toX: string; toY: string } => {
  const [x, y] = key.split(',') as [string, string];
  return { kind: 'MOVE', toX: x, toY: y };
};

/** A world where A has observed grind {grain 9} at the centre and invented the mill (accepted at tick 20). */
function withMill(params = PARAMS): { w: G2World; mill: string } {
  const w = new G2World(params);
  expect(w.outcome('pA', w.run('pA', A, experimentOp('grind', { grain: 9 })).key)).toBe('completed');
  w.mustAccept('pA', invent('mill', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
  w.tickTo(20);
  const mill = defIdOf(inventionIdOf('pA', 'mill'));
  expect(w.state.get('know', [A, mill])).toBeDefined();
  return { w, mill };
}

describe('Parameters g2-params-v10 (§2)', () => {
  const research = (patch: object): unknown => ({ ...G2_PARAMS, research: { ...G2_PARAMS.research, ...patch } });
  it('the fixture is v10 with the research block', () => {
    expect(G2_PARAMS.schema).toBe('g2-params-v10');
    expect(G2_PARAMS.research).toEqual({ lawPerMille: '500', lawLossPerMille: '500', maxLawQty: '12', reviewTicks: '6', reviewPerStep: '12' });
    expect(() => validateG2Params(G2_PARAMS)).not.toThrow();
  });
  it.each([
    ['lawPerMille 1001', { lawPerMille: '1001' }],
    ['lawLossPerMille 1001', { lawLossPerMille: '1001' }],
    ['maxLawQty 0', { maxLawQty: '0' }],
    ['maxLawQty 17 > maxExperimentQty', { maxLawQty: '17' }],
    ['reviewTicks 0', { reviewTicks: '0' }],
    ['reviewTicks > contract.maxTicks', { reviewTicks: '51841' }],
    ['reviewPerStep > contract.maxTicks', { reviewPerStep: '51841' }],
    ['an unknown field', { extra: '1' }],
  ])('refuses %s (INVALID_PARAMS, stage params)', (_name, patch) => {
    expect(() => validateG2Params(research(patch))).toThrow(/g2-params-v10: research/);
  });
  it('accepts the bounds: lawPerMille 0 and 1000, maxLawQty 16, reviewPerStep 0', () => {
    expect(() => validateG2Params(research({ lawPerMille: '0', lawLossPerMille: '1000', maxLawQty: '16', reviewPerStep: '0' }))).not.toThrow();
    expect(() => validateG2Params(research({ lawPerMille: '1000', lawLossPerMille: '0', maxLawQty: '1', reviewTicks: '51840', reviewPerStep: '51840' }))).not.toThrow();
  });
  it('refuses the old schema g2-params-v9', () => {
    const { research: _r, ...v9 } = { ...G2_PARAMS, schema: 'g2-params-v9' };
    expect(() => validateG2Params(v9)).toThrow(/g2-params-v10/);
    expect(() => validateG2Params({ ...G2_PARAMS, schema: 'g2-params-v9' })).toThrow(/schema must be "g2-params-v10"/);
  });
});

describe('ids (§7.1, §7.5)', () => {
  it('findingId = hex24(H("finding", [m, k, X, outputs])); inventionId = "i/" + hex24(H("invention-id", [p, key])); defId = "d/" + the same', () => {
    expect(findingIdOf('grind', 'centre', { grain: '9' }, { ore: '2' })).toBe(indepH('finding', ['grind', 'centre', { grain: '9' }, { ore: '2' }]).slice(0, 24));
    const h = indepH('invention-id', ['pA', 'mill']).slice(0, 24);
    expect(inventionIdOf('pA', 'mill')).toBe(`i/${h}`);
    expect(defIdOf(`i/${h}`)).toBe(`d/${h}`);
  });
});

describe('ASSAY (§6.1)', () => {
  it('NOT_AVAILABLE at a centre; at a field the item "assayed" {x, y, kind, grade}; fatigue + 1 and readyTick T + 1', () => {
    const w = new G2World(PARAMS);
    expect(w.outcome('pA', w.run('pA', A, assayOp()).key)).toBe('failed:NOT_AVAILABLE');
    expect(w.outcome('pA', w.run('pA', A, moveTo('30,9')).key)).toBe('completed');
    const fatigue = BigInt(w.fatigue(A));
    const { key } = w.run('pA', A, assayOp());
    expect(w.outcome('pA', key)).toBe('completed');
    expect(BigInt(w.fatigue(A))).toBe(fatigue + 1n);
    expect(w.state.get('body', A)?.readyTick).toBe((BigInt(w.state.head().tick) + 1n).toString()); // the ASSAY ran in the last tick
    expect(lastResearch(w.state, A)).toMatchObject({ kind: 'research', event: 'assayed', invention: null, def: null, detail: { x: '30', y: '9', kind: 'field', grade: '5' }, attention: 'notify' });
  });

  it('PACE for a second body op of the same tick (in the execution only); EXHAUSTED at fatigueMax (in the dry run too)', () => {
    const w = new G2World(PARAMS);
    w.run('pA', A, moveTo('30,9'));
    const k1 = w.order('pA', A, assayOp());
    const k2 = w.order('pA', A, assayOp());
    while (w.outcome('pA', k2).startsWith('pending')) w.tick();
    expect([w.outcome('pA', k1), w.outcome('pA', k2)]).toEqual(['completed', 'failed:PACE']);
    // with fatigueMax 1 the second ASSAY of a plan is EXHAUSTED already in the dry run of stage 0: nothing happens
    const tired = new G2World(g2With({ laws: { fatigueMax: '1' } }, PARAMS));
    tired.run('pA', A, moveTo('30,9'));
    const fatigue = tired.fatigue(A);
    expect(tired.outcome('pA', tired.run('pA', A, assayOp(), assayOp()).key)).toBe('failed:EXHAUSTED');
    expect(tired.fatigue(A)).toBe(fatigue);
    expect(researchItems(tired.state, A)).toEqual([]);
  });

  it('NOT_AVAILABLE without the "work" capability, and off any place', () => {
    const w = new G2World(PARAMS);
    const d = w.state.edit();
    const actor = w.state.get('actor', A)!;
    d.put('actor', A, { ...actor, capabilities: actor.capabilities.filter((c) => c !== 'work') });
    w.state = d.build();
    w.run('pA', A, moveTo('30,9'));
    expect(w.outcome('pA', w.run('pA', A, assayOp()).key)).toBe('failed:NOT_AVAILABLE');
  });
});

describe('EXPERIMENT (§6.1, §6.2, §7.1, §9)', () => {
  it('none, partial and complete at the centre: every input is used up (sinks.experiment), nothing is made', () => {
    const w = new G2World(PARAMS);
    const grain0 = BigInt(w.qty(A, 'grain'));
    // heat has no law at a centre
    w.run('pA', A, experimentOp('heat', { grain: 3 }));
    expect(lastResearch(w.state, A)).toMatchObject({
      event: 'observed',
      detail: { method: 'heat', place: 'centre', x: '30', y: '10', inputs: { grain: '3' }, outcome: 'none', took: [], short: [], times: '0', outputs: {}, finding: null },
    });
    // grind takes grain 9: 5 is too few
    w.run('pA', A, experimentOp('grind', { grain: 5 }));
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'partial', took: ['grain'], short: ['grain'], times: '0', outputs: {}, finding: null } });
    // 16 is one reaction (16 div 9 = 1)
    w.run('pA', A, experimentOp('grind', { grain: 16 }));
    const f1 = findingIdOf('grind', 'centre', { grain: '16' }, { ore: '2' });
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'complete', took: [], short: [], times: '1', outputs: { ore: '2' }, finding: f1 } });
    expect(w.state.get('finding', [A, f1])).toEqual({ actorId: A, findingId: f1, method: 'grind', place: 'centre', inputs: { grain: '16' }, outputs: { ore: '2' }, x: '30', y: '10', tick: lastResearch(w.state, A)!.tick });
    // press: grain 8 → tools 1, twice with 16
    w.run('pA', A, experimentOp('press', { grain: 16 }));
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'complete', times: '2', outputs: { tools: '2' } } });
    expect(ledger(w.state, 'grain').sinks['experiment']).toBe('40');
    expect(w.qty(A, 'ore')).toBe('0');
    // the daily job may have fed the body: what experiments used is exactly 40
    const eaten = BigInt(ledger(w.state, 'grain').sinks['eat'] ?? '0');
    expect(BigInt(w.qty(A, 'grain'))).toBeGreaterThanOrEqual(grain0 - 40n - eaten);
    w.state.assertIndexesConsistent();
  });

  it('the same observation again: the finding row stays as it was (its first tick), and the item names it', () => {
    const w = new G2World(PARAMS);
    w.run('pA', A, experimentOp('grind', { grain: 9 }));
    const f = findingIdOf('grind', 'centre', { grain: '9' }, { ore: '2' });
    const first = w.state.get('finding', [A, f]);
    w.tick(3);
    w.run('pA', A, experimentOp('grind', { grain: 9 }));
    expect(w.state.get('finding', [A, f])).toEqual(first);
    expect(w.state.findingIdsOf(A)).toEqual([f]);
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'complete', finding: f } });
  });

  it('INSUFFICIENT when the body holds less than the inputs (nothing used up, no item)', () => {
    const w = new G2World(PARAMS);
    const { key } = w.run('pA', A, experimentOp('grind', { ore: 1 }));
    expect(w.outcome('pA', key)).toBe('failed:INSUFFICIENT');
    expect(researchItems(w.state, A)).toEqual([]);
    expect(ledger(w.state, 'ore').sinks['experiment']).toBe('0');
  });

  it('a later op of the same stage that fails in the execution leaves no finding and no item (and nothing used up)', () => {
    const w = new G2World(PARAMS);
    // stage 1: the experiment and a transfer of 60 grain; the dry run at stage 0 passes with 80 grain
    w.mustAccept('pA', g2Command('k', A, 20, g2Stage(0, say('go')), g2Stage(3, experimentOp('grind', { grain: 9 }), { kind: 'TRANSFER', to: A2, resource: 'grain', qty: '60' })));
    w.tick();
    // in between, A gives 20 grain away
    w.run('pA', A, { kind: 'TRANSFER', to: A2, resource: 'grain', qty: '20' });
    w.tick(5);
    expect(w.outcome('pA', 'k')).toBe('failed:INSUFFICIENT');
    expect(w.state.findingIdsOf(A)).toEqual([]);
    expect(researchItems(w.state, A)).toEqual([]);
    expect(ledger(w.state, 'grain').sinks['experiment']).toBe('0');
  });

  it('at a field: complete when the grade suffices, faint when it does not, partial with an empty short', () => {
    const w = new G2World(PARAMS);
    w.run('pA', A, { kind: 'BUY', resource: 'ore', qty: '4' }, { kind: 'BUY', resource: 'wood', qty: '6' });
    w.run('pA', A, moveTo('30,9')); // grade 5
    w.run('pA', A, experimentOp('press', { ore: 1 })); // press,field needs grade 4
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { place: 'field', x: '30', y: '9', outcome: 'complete', times: '1', outputs: { grain: '1' } } });
    w.run('pA', A, experimentOp('grind', { grain: 2, wood: 3 })); // grind,field needs grade 6
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'faint', took: [], short: [], times: '0', outputs: {}, finding: null } });
    w.run('pA', A, moveTo('29,9')); // grade 9
    w.run('pA', A, experimentOp('grind', { wood: 3 })); // enough wood, no grain at all
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'partial', took: ['wood'], short: [], times: '0', outputs: {} } });
    expect(ledger(w.state, 'wood').sinks['experiment']).toBe('6');
  });

  it('NOT_AVAILABLE without the "craft" capability or off any place (a passable cell that is no site)', () => {
    const w = new G2World(PARAMS);
    const d = w.state.edit();
    d.delete('site', '30,9');
    w.state = d.build();
    w.run('pA', A, moveTo('30,9'));
    expect(w.outcome('pA', w.run('pA', A, experimentOp('grind', { grain: 9 })).key)).toBe('failed:NOT_AVAILABLE');
  });

  it('no more finding rows than maxFindings: the item names none, an observation already kept still names its row', () => {
    const w = new G2World(PARAMS);
    w.run('pA', A, experimentOp('grind', { grain: 9 }));
    const kept = findingIdOf('grind', 'centre', { grain: '9' }, { ore: '2' });
    const d = w.state.edit();
    for (let i = 0; i < 255; i++) {
      const id = i.toString(16).padStart(24, '0');
      d.put('finding', [A, id], { actorId: A, findingId: id, method: 'grind', place: 'centre', inputs: { grain: '9' }, outputs: { ore: String(1000 + i) }, x: '30', y: '10', tick: '0' });
    }
    w.state = d.build();
    expect(w.state.findingIdsOf(A)).toHaveLength(256);
    w.run('pA', A, experimentOp('grind', { grain: 10 }));
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'complete', finding: null } });
    expect(w.state.findingIdsOf(A)).toHaveLength(256);
    w.run('pA', A, experimentOp('grind', { grain: 9 }));
    expect(lastResearch(w.state, A)).toMatchObject({ detail: { outcome: 'complete', finding: kept } });
  });
});

describe('invent-v1 and the review (§8.1, §8.2)', () => {
  it('a one-step definition: submitted (decideTick = E + reviewTicks + reviewPerStep × method steps), accepted at decideTick', () => {
    const w = new G2World(PARAMS);
    w.run('pA', A, experimentOp('grind', { grain: 9 })); // tick 1
    const receipt = w.mustAccept('pA', invent('mill', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    expect(receipt).toMatchObject({ kind: 'invent', status: 'applied', reason: null, pc: null });
    const id = inventionIdOf('pA', 'mill');
    expect(inventionRow(w.state, id)).toEqual({
      inventionId: id,
      actor: A,
      nameB64: NAME,
      place: 'centre',
      inputs: { grain: '9' },
      outputs: { ore: '2' },
      steps: MILL.steps,
      openedTick: '2',
      decideTick: '20',
      status: 'reviewing',
      reasons: [],
      def: null,
    });
    expect(lastResearch(w.state, A)).toMatchObject({ tick: '1', event: 'submitted', invention: id, def: null, detail: { decideTick: '20' }, attention: 'notify' });
    w.tickTo(19);
    expect(inventionRow(w.state, id).status).toBe('reviewing');
    w.tick();
    const defId = defIdOf(id);
    expect(inventionRow(w.state, id)).toMatchObject({ status: 'accepted', reasons: [], def: defId });
    const def: DefRow = { defId, inventor: A, nameB64: NAME, place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: MILL.steps as DefRow['steps'], methods: ['grind'], flatSteps: '1', createdTick: '20', invention: id };
    expect(w.state.get('def', defId)).toEqual(def);
    const know: KnowRow = { actorId: A, defId, tick: '20', via: 'invented', contract: null };
    expect(w.state.get('know', [A, defId])).toEqual(know);
    // the decision is raised one level (notify → wake)
    expect(lastResearch(w.state, A)).toMatchObject({ tick: '20', event: 'accepted', invention: id, def: defId, detail: null, attention: 'wake' });
    w.state.assertIndexesConsistent();
  });

  it('the review reasons: NO_EVIDENCE per step and nothing more; FLOW_SHORT; FLOW_END; DUPLICATE', () => {
    const { w, mill } = withMill();
    w.mustAccept('pA', invent('e1', A, 'centre', { grain: '8' }, { tools: '1' }, [mstep('press', { grain: '8' }, { tools: '1' }), mstep('heat', { tools: '1' }, { tools: '1' })]));
    w.mustAccept('pA', invent('e2', A, 'centre', { grain: '5' }, { ore: '2' }, MILL.steps));
    w.mustAccept('pA', invent('e3', A, 'centre', { grain: '10' }, { ore: '2' }, MILL.steps));
    w.mustAccept('pA', invent('e4', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    w.tick(40);
    expect(inventionRow(w.state, inventionIdOf('pA', 'e1'))).toMatchObject({
      status: 'rejected',
      reasons: [
        { code: 'NO_EVIDENCE', step: '0', detail: null },
        { code: 'NO_EVIDENCE', step: '1', detail: null },
      ],
      def: null,
    });
    expect(inventionRow(w.state, inventionIdOf('pA', 'e2')).reasons).toEqual([{ code: 'FLOW_SHORT', step: '0', detail: { resource: 'grain', need: '9', have: '5' } }]);
    expect(inventionRow(w.state, inventionIdOf('pA', 'e3')).reasons).toEqual([{ code: 'FLOW_END', step: null, detail: { left: { grain: '1', ore: '2' } } }]);
    expect(inventionRow(w.state, inventionIdOf('pA', 'e4')).reasons).toEqual([{ code: 'DUPLICATE', step: null, detail: { def: mill } }]);
    const rejected = researchItems(w.state, A).filter((i) => (i as unknown as { event: string }).event === 'rejected');
    expect(rejected).toHaveLength(4);
    // decided in (decideTick, inventionId) order: e1 has two method steps, so it comes last
    expect(rejected.map((i) => (i as unknown as { invention: string }).invention)).toEqual(['e2', 'e3', 'e4', 'e1'].map((k) => inventionIdOf('pA', k)));
    expect(rejected[3]).toMatchObject({ attention: 'wake', def: null, detail: [{ code: 'NO_EVIDENCE', step: '0', detail: null }, { code: 'NO_EVIDENCE', step: '1', detail: null }] });
  });

  it('use steps: composition (no review time per use step; methods and flatSteps of the expansion), UNKNOWN_DEF and PLACE', () => {
    const { w, mill } = withMill();
    w.mustAccept('pA', invent('twice', A, 'centre', { grain: '18' }, { ore: '4' }, [ustep(mill, 2)]));
    const twice = inventionIdOf('pA', 'twice');
    expect(inventionRow(w.state, twice).decideTick).toBe(String(21 + 6));
    w.mustAccept('pA', invent('elsewhere', A, 'field', { grain: '9' }, { ore: '2' }, [ustep(mill, 1)]));
    w.mustAccept('pA', invent('stranger', A2, 'centre', { grain: '9' }, { ore: '2' }, [ustep(mill, 1)]));
    w.tick(7);
    expect(w.state.get('def', defIdOf(twice))).toMatchObject({ methods: ['grind'], flatSteps: '2', steps: [{ kind: 'use', def: mill, times: '2' }] });
    expect(inventionRow(w.state, inventionIdOf('pA', 'elsewhere')).reasons).toEqual([{ code: 'PLACE', step: '0', detail: null }]);
    expect(inventionRow(w.state, inventionIdOf('pA', 'stranger')).reasons).toEqual([{ code: 'UNKNOWN_DEF', step: '0', detail: null }]);
    // a definition of definitions: 2 × (2 × 1) + 1 flat steps, the methods of both
    w.run('pA', A, experimentOp('press', { grain: 8 }));
    w.mustAccept('pA', invent('mix', A, 'centre', { grain: '44' }, { ore: '8', tools: '1' }, [ustep(defIdOf(twice), 2), mstep('press', { grain: '8' }, { tools: '1' })]));
    w.tick(1 + 6 + 12);
    expect(w.state.get('def', defIdOf(inventionIdOf('pA', 'mix')))).toMatchObject({ methods: ['grind', 'press'], flatSteps: '5' });
  });

  it('the review reads the state at decideTick: an experiment made while it is under review is evidence', () => {
    const w = new G2World(PARAMS);
    w.mustAccept('pA', invent('tools', A, 'centre', { grain: '8' }, { tools: '1' }, [mstep('press', { grain: '8' }, { tools: '1' })]));
    const id = inventionIdOf('pA', 'tools');
    w.run('pA', A, experimentOp('press', { grain: 8 }));
    w.tickTo(Number(inventionRow(w.state, id).decideTick));
    expect(inventionRow(w.state, id).status).toBe('accepted');
  });

  it('BUSY at maxOpenInventions proposals of the principal’s live bodies; forget is not limited', () => {
    const w = new G2World(PARAMS);
    for (let i = 0; i < Number(MAX_OPEN_INVENTIONS); i++) w.mustAccept('pA', invent(`p${String(i)}`, i % 2 === 0 ? A : A2, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    w.tick();
    const busy = w.accept('pA', invent('p9', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    expect(busy).toMatchObject({ code: 'BUSY', retryAfterTick: '2' });
    expect(w.accept('pB', invent('p9', B, MILL.place, MILL.inputs, MILL.outputs, MILL.steps)).code).toBe('ACCEPTED');
    w.tickTo(19);
    // decided at 19: the slots are free again
    expect(w.accept('pA', invent('p9', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps)).code).toBe('ACCEPTED');
  });

  it('the proposals of a body that has ended are not counted, and are abandoned at decideTick without an item', () => {
    const w = new G2World(g2With({ population: { start: '100' }, muse: { lifespanTicks: '6' } }, PARAMS));
    const r = incarnate(w.state, w.env, 'pM', 's/0');
    if (r.code !== 'INCARNATED') throw new Error(r.code);
    w.state = r.state;
    const m = r.actorId;
    for (let i = 0; i < 4; i++) w.mustAccept('pM', invent(`m${String(i)}`, m, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    expect(openInventionCountOf(w.state, 'pM', 1n)).toBe(4n);
    w.tickTo(6);
    expect(openInventionCountOf(w.state, 'pM', 7n)).toBe(0n);
    expect(w.accept('pM', invent('late', m, MILL.place, MILL.inputs, MILL.outputs, MILL.steps)).code).toBe('NOT_AVAILABLE');
    const items = researchItems(w.state, m).length;
    w.tickTo(19);
    for (let i = 0; i < 4; i++) expect(inventionRow(w.state, inventionIdOf('pM', `m${String(i)}`))).toMatchObject({ status: 'abandoned', reasons: [], def: null });
    expect(researchItems(w.state, m)).toHaveLength(items);
    // a hand-built state: a live body of the principal next to a dead one with four proposals under review
    const d = w.state.edit();
    d.put('muse', A2, { ...w.state.get('muse', A2)!, owner: 'pM' });
    for (let i = 0; i < 4; i++) {
      const id = `i/${String(i).padStart(24, '0')}`;
      d.put('invention', id, { ...inventionRow(w.state, inventionIdOf('pM', 'm0')), inventionId: id, status: 'reviewing', decideTick: '100' });
    }
    const s = d.build();
    expect(openInventionCountOf(s, 'pM', 20n)).toBe(0n);
    s.assertIndexesConsistent();
  });

  it('LIMIT when the body knows maxKnown definitions (with TOO_COMPLEX and DUPLICATE gathered alongside); forgetting one lifts it', () => {
    const { w, mill } = withMill();
    const d = w.state.edit();
    const millRow = w.state.get('def', mill)!;
    for (let i = 1; i < Number(MAX_KNOWN); i++) {
      const id = `d/${i.toString(16).padStart(24, '0')}`;
      d.put('def', id, { ...millRow, defId: id, flatSteps: '64', inputs: { grain: String(9 * (i + 1)) }, outputs: { ore: String(2 * (i + 1)) } });
      d.put('know', [A, id], { actorId: A, defId: id, tick: '20', via: 'taught', contract: null });
    }
    w.state = d.build();
    expect(w.state.knownDefIdsOf(A)).toHaveLength(64);
    const big = `d/${(1).toString(16).padStart(24, '0')}`; // 18 → 4, flatSteps 64
    w.mustAccept('pA', invent('full', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    w.mustAccept('pA', invent('huge', A, 'centre', { grain: '36' }, { ore: '8' }, [ustep(big, 2)]));
    w.tick(19);
    expect(inventionRow(w.state, inventionIdOf('pA', 'full')).reasons).toEqual([
      { code: 'DUPLICATE', step: null, detail: { def: mill } },
      { code: 'LIMIT', step: null, detail: null },
    ]);
    expect(inventionRow(w.state, inventionIdOf('pA', 'huge')).reasons).toEqual([
      { code: 'TOO_COMPLEX', step: null, detail: null },
      { code: 'LIMIT', step: null, detail: null },
    ]);
    w.mustAccept('pA', forget('f', A, mill, null));
    w.mustAccept('pA', invent('again', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps));
    w.tick(19);
    expect(inventionRow(w.state, inventionIdOf('pA', 'again')).status).toBe('accepted');
  });

  it('structure: names, places, bags, steps (INVALID_DECLARATION); authority: the owner of a live body, a new id (NOT_AVAILABLE)', () => {
    const w = new G2World(PARAMS);
    const bad = (patch: object): string => w.accept('pA', { ...invent('x', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps), ...patch }).code;
    expect(bad({ nameB64: '' })).toBe('INVALID_DECLARATION');
    expect(bad({ nameB64: 'not base64' })).toBe('INVALID_DECLARATION');
    expect(bad({ nameB64: Buffer.from('x'.repeat(65)).toString('base64') })).toBe('INVALID_DECLARATION');
    expect(bad({ place: 'market' })).toBe('INVALID_DECLARATION');
    expect(bad({ inputs: {} })).toBe('INVALID_DECLARATION');
    expect(bad({ inputs: { coin: '1' } })).toBe('INVALID_DECLARATION');
    expect(bad({ inputs: { grain: '1000' } })).toBe('INVALID_DECLARATION');
    expect(bad({ outputs: { grain: '0' } })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: [] })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: Array.from({ length: 9 }, () => MILL.steps[0]) })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: [ustep('d/123', 1)] })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: [ustep(`d/${'0'.repeat(24)}`, 10)] })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: [ustep(`d/${'0'.repeat(24)}`, 0)] })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: [mstep('boil', { grain: '1' }, { ore: '1' })] })).toBe('INVALID_DECLARATION');
    expect(bad({ extra: 1 })).toBe('INVALID_DECLARATION');
    expect(bad({ steps: [ustep(`d/${'0'.repeat(24)}`, 9)], nameB64: Buffer.from('x'.repeat(64)).toString('base64') })).toBe('ACCEPTED');
    expect(w.accept('pB', invent('y', A, MILL.place, MILL.inputs, MILL.outputs, MILL.steps)).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', invent('x', A, MILL.place, MILL.inputs, { ore: '3' }, MILL.steps)).code).toBe('KEY_REUSED');
  });
});

describe('APPLY (§6.1, §6.3)', () => {
  it('takes the inputs (sinks.transform) and adds the outputs (sources.transform); fatigue + 1', () => {
    const { w, mill } = withMill();
    const grain = BigInt(w.qty(A, 'grain'));
    const fatigue = BigInt(w.fatigue(A));
    const { key } = w.run('pA', A, applyOp(mill));
    expect(w.outcome('pA', key)).toBe('completed');
    expect(w.qty(A, 'ore')).toBe('2');
    expect(BigInt(w.qty(A, 'grain'))).toBeLessThanOrEqual(grain - 9n);
    expect(ledger(w.state, 'grain').sinks['transform']).toBe('9');
    expect(ledger(w.state, 'ore').sources['transform']).toBe('2');
    expect(BigInt(w.fatigue(A))).toBeGreaterThanOrEqual(fatigue - 2n);
  });

  it('a material on both sides is booked in gross (not netted)', () => {
    const { w } = withMill();
    w.run('pA', A, { kind: 'BUY', resource: 'ore', qty: '1' });
    w.mustAccept('pA', invent('plus', A, 'centre', { grain: '9', ore: '1' }, { ore: '3' }, MILL.steps));
    w.tick(19);
    const plus = defIdOf(inventionIdOf('pA', 'plus'));
    expect(w.state.get('know', [A, plus])).toBeDefined();
    w.run('pA', A, applyOp(plus));
    expect(w.qty(A, 'ore')).toBe('3');
    expect(ledger(w.state, 'ore').sinks['transform']).toBe('1');
    expect(ledger(w.state, 'ore').sources['transform']).toBe('3');
  });

  it('NOT_AVAILABLE for a definition the body does not know (whether it exists or not) and away from its kind of place', () => {
    const { w, mill } = withMill();
    expect(w.outcome('pA', w.run('pA', A, applyOp(`d/${'0'.repeat(24)}`)).key)).toBe('failed:NOT_AVAILABLE');
    expect(w.outcome('pA', w.run('pA', A2, applyOp(mill)).key)).toBe('failed:NOT_AVAILABLE');
    w.run('pA', A, moveTo('30,9'));
    expect(w.outcome('pA', w.run('pA', A, applyOp(mill)).key)).toBe('failed:NOT_AVAILABLE');
  });

  it('NO_REACTION where the grade is too low; INSUFFICIENT first, whatever the grade', () => {
    const w = new G2World(PARAMS);
    w.run('pA', A, { kind: 'BUY', resource: 'ore', qty: '3' });
    w.run('pA', A, moveTo('30,9')); // grade 5 ≥ 4
    w.run('pA', A, experimentOp('press', { ore: 1 }));
    w.mustAccept('pA', invent('press', A, 'field', { ore: '1' }, { grain: '1' }, [mstep('press', { ore: '1' }, { grain: '1' })]));
    w.tick(19);
    const press = defIdOf(inventionIdOf('pA', 'press'));
    expect(w.outcome('pA', w.run('pA', A, applyOp(press)).key)).toBe('completed');
    w.run('pA', A, moveTo('29,9'), moveTo('29,10')); // grade 2 < 4
    expect(w.outcome('pA', w.run('pA', A, applyOp(press)).key)).toBe('failed:NO_REACTION');
    w.run('pA', A, { kind: 'TRANSFER', to: A2, resource: 'ore', qty: '1' });
    expect(w.qty(A, 'ore')).toBe('0');
    expect(w.outcome('pA', w.run('pA', A, applyOp(press)).key)).toBe('failed:INSUFFICIENT');
  });

  it('a delegate with "work" only cannot APPLY, EXPERIMENT or ASSAY (NOT_AVAILABLE at acceptance); "command" can', () => {
    const { w, mill } = withMill();
    const grant = (ops: string[]): object => ({ kind: 'grant', from: A, to: B, ops, after: '0', until: '50' });
    w.mustAccept('pA', { schema: 'contract-v1', key: 'g', actor: A, parties: [A, B], acceptBy: '40', terms: [grant(['work'])] });
    w.mustAccept('pB', { schema: 'accept-v1', key: 'a', actor: B, contract: contractIdOf('pA', 'g') });
    w.tick(2);
    for (const op of [applyOp(mill), experimentOp('grind', { grain: 9 }), assayOp()]) {
      expect(w.accept('pB', g2Command(`w${op.kind}`, A, 40, g2Stage(0, op))).code).toBe('NOT_AVAILABLE');
    }
    expect(w.accept('pB', g2Command('say', A, 40, g2Stage(0, say('hi')))).code).toBe('ACCEPTED');
  });
});

describe('forget-v1 (§8.4)', () => {
  it('drops a known definition (the def row stays; APPLY is then NOT_AVAILABLE) or a finding; no item', () => {
    const { w, mill } = withMill();
    const f = findingIdOf('grind', 'centre', { grain: '9' }, { ore: '2' });
    const items = researchItems(w.state, A).length;
    expect(w.mustAccept('pA', forget('f1', A, mill, null))).toMatchObject({ kind: 'forget', status: 'applied' });
    expect(w.state.get('know', [A, mill])).toBeUndefined();
    expect(w.state.get('def', mill)).toBeDefined();
    w.mustAccept('pA', forget('f2', A, null, f));
    expect(w.state.get('finding', [A, f])).toBeUndefined();
    expect(researchItems(w.state, A)).toHaveLength(items);
    expect(w.outcome('pA', w.run('pA', A, applyOp(mill)).key)).toBe('failed:NOT_AVAILABLE');
    w.state.assertIndexesConsistent();
  });

  it('NOT_AVAILABLE for a row that is not there, another body’s row or another principal; INVALID_DECLARATION unless exactly one is named', () => {
    const { w, mill } = withMill();
    const f = findingIdOf('grind', 'centre', { grain: '9' }, { ore: '2' });
    expect(w.accept('pA', forget('a', A2, mill, null)).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pB', forget('b', A, mill, null)).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', forget('c', A, null, '0'.repeat(24))).code).toBe('NOT_AVAILABLE');
    expect(w.accept('pA', forget('d', A, mill, f)).code).toBe('INVALID_DECLARATION');
    expect(w.accept('pA', forget('e', A, null, null)).code).toBe('INVALID_DECLARATION');
    expect(w.accept('pA', forget('g', A, null, 'XYZ')).code).toBe('INVALID_DECLARATION');
    expect(w.accept('pA', forget('h', A, 'd/x', null)).code).toBe('INVALID_DECLARATION');
  });
});

describe('the teach term (§10)', () => {
  const C = 'n/2/0';
  const teach = (from: string, to: string, def: string, after: number, spec: object | null): object => ({ kind: 'teach', from, to, def, after: String(after), spec });
  const offer = (key: string, terms: object[], parties = [A, B]): object => ({ schema: 'contract-v1', key, actor: A, parties, acceptBy: '200', terms });
  const contract = (w: G2World, key: string): ContractRow => w.state.get('contract', contractIdOf('pA', key))!;
  const agree = (w: G2World, key: string, body: object, as = 'pB', actor = B): void => {
    w.mustAccept('pA', body);
    w.mustAccept(as, { schema: 'accept-v1', key: `acc-${key}`, actor, contract: contractIdOf('pA', key) });
  };

  it('pay and teach after 0 change hands in the activation tick; know via "taught" with the contract; "taught" {def, to} to every party', () => {
    const { w, mill } = withMill();
    const spec = { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' } };
    agree(w, 'sale', offer('sale', [{ kind: 'deposit', party: B, resource: 'coin', qty: '5' }, { kind: 'pay', to: A, resource: 'coin', qty: '5', after: '0', onDelivery: null, onBreach: null }, teach(A, B, mill, 0, spec)]));
    w.tick();
    const cid = contractIdOf('pA', 'sale');
    expect(contract(w, 'sale')).toMatchObject({ status: 'completed', termState: ['done', 'paid', 'taught'] });
    expect(w.state.get('know', [B, mill])).toEqual({ actorId: B, defId: mill, tick: '21', via: 'taught', contract: cid });
    for (const body of [A, B]) {
      expect(w.state.rows('exp').filter((r) => r.actorId === body && r.kind === 'contract').map((r) => (r as unknown as { event: string }).event)).toContain('taught');
    }
    expect(w.state.rows('exp').find((r) => r.actorId === B && r.kind === 'contract' && (r as unknown as { event: string }).event === 'taught')).toMatchObject({ term: '2', detail: { def: mill, to: B } });
    // B may now run it
    w.run('pB', B, experimentOp('heat', { grain: 1 }));
    expect(w.outcome('pB', w.run('pB', B, applyOp(mill)).key)).toBe('completed');
  });

  it('the offer does not look at what `from` knows; activation fails NOT_AVAILABLE when `from` does not know it or the spec differs', () => {
    const { w, mill } = withMill();
    agree(w, 'x1', offer('x1', [teach(A2, B, mill, 0, null)], [A, A2, B]));
    w.mustAccept('pA', { schema: 'accept-v1', key: 'acc-a2', actor: A2, contract: contractIdOf('pA', 'x1') });
    agree(w, 'x2', offer('x2', [teach(A, B, mill, 0, { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '3' } })]));
    w.tick();
    expect(contract(w, 'x1')).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
    expect(contract(w, 'x2')).toMatchObject({ status: 'failed', reason: 'NOT_AVAILABLE' });
    expect(w.state.get('know', [B, mill])).toBeUndefined();
  });

  it('`to` already knows: taught without a new row; after > 0 teaches at activeTick + after; cancelled by agreement: void', () => {
    const { w, mill } = withMill();
    agree(w, 'own', offer('own', [teach(A, A2, mill, 0, null)], [A, A2]), 'pA', A2);
    w.tick();
    const before = w.state.get('know', [A2, mill]);
    agree(w, 'again', offer('again', [teach(A, A2, mill, 0, null)], [A, A2]), 'pA', A2);
    w.tick();
    expect(contract(w, 'again')).toMatchObject({ status: 'completed', termState: ['taught'] });
    expect(w.state.get('know', [A2, mill])).toEqual(before);
    agree(w, 'later', offer('later', [teach(A, B, mill, 3, null)]));
    w.tick();
    const active = Number(contract(w, 'later')['activeTick']);
    w.tickTo(active + 2);
    expect(w.state.get('know', [B, mill])).toBeUndefined();
    w.tick();
    expect(w.state.get('know', [B, mill])).toMatchObject({ tick: String(active + 3), via: 'taught' });
    agree(w, 'off', offer('off', [teach(A, C, mill, 10, null)], [A, C]), 'pC', C);
    w.tick();
    w.mustAccept('pA', { schema: 'withdraw-v1', key: 'wa', actor: A, contract: contractIdOf('pA', 'off') });
    w.mustAccept('pC', { schema: 'withdraw-v1', key: 'wc', actor: C, contract: contractIdOf('pA', 'off') });
    w.tick();
    expect(contract(w, 'off')).toMatchObject({ status: 'cancelled', termState: ['void'] });
    expect(w.state.get('know', [C, mill])).toBeUndefined();
  });

  it('void when `to` knows maxKnown definitions already', () => {
    const { w, mill } = withMill();
    const d = w.state.edit();
    const millRow = w.state.get('def', mill)!;
    for (let i = 1; i <= Number(MAX_KNOWN); i++) {
      const id = `d/${i.toString(16).padStart(24, '0')}`;
      d.put('def', id, { ...millRow, defId: id });
      d.put('know', [B, id], { actorId: B, defId: id, tick: '20', via: 'taught', contract: null });
    }
    w.state = d.build();
    agree(w, 'full', offer('full', [teach(A, B, mill, 0, null)]));
    w.tick();
    expect(contract(w, 'full')).toMatchObject({ status: 'completed', termState: ['void'] });
    expect(w.state.get('know', [B, mill])).toBeUndefined();
  });

  it('structure: from and to differ, are parties; def a definition id; 0 <= after <= maxTicks; spec null or place and bags; no part of the conservation', () => {
    const w = new G2World(PARAMS);
    const code = (t: object): string => w.accept('pA', offer('s', [t])).code;
    const def = `d/${'a'.repeat(24)}`;
    expect(code(teach(A, A, def, 0, null))).toBe('INVALID_DECLARATION');
    expect(code(teach(A, A2, def, 0, null))).toBe('INVALID_DECLARATION');
    expect(code(teach(A, B, 'i/x', 0, null))).toBe('INVALID_DECLARATION');
    expect(code(teach(A, B, def, 51841, null))).toBe('INVALID_DECLARATION');
    expect(code(teach(A, B, def, 0, { place: 'centre', inputs: { grain: '9' } }))).toBe('INVALID_DECLARATION');
    expect(code(teach(A, B, def, 0, { place: 'moon', inputs: { grain: '9' }, outputs: { ore: '2' } }))).toBe('INVALID_DECLARATION');
    expect(code({ ...teach(A, B, def, 0, null), extra: '1' })).toBe('INVALID_DECLARATION');
    expect(code(teach(A, B, def, 0, { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' } }))).toBe('ACCEPTED');
  });
});

describe('contract items once per body (§12)', () => {
  it('a member of an organisation party who is also a party gets each item once; the offerer never hears of its own offer', () => {
    const w = new G2World(PARAMS);
    const org = orgIdOf('pA', 'g');
    w.mustAccept('pA', { schema: 'org-found-v1', key: 'g', actor: A, nameB64: NAME, charter: { decision: 'head', votingTicks: '10' } });
    w.tick();
    w.mustAccept('pA', { schema: 'org-propose-v1', key: 'ad', actor: A, org, action: { kind: 'admit', actor: B } });
    w.tick();
    w.mustAccept('pB', { schema: 'org-join-v1', key: 'j', actor: B, org });
    // A offers to the organisation (A, B) and itself: A hears nothing of the offer, B once
    const terms = [{ kind: 'deposit', party: A, resource: 'coin', qty: '1' }, { kind: 'pay', to: org, resource: 'coin', qty: '1', after: '0', onDelivery: null, onBreach: null }];
    w.mustAccept('pA', { schema: 'contract-v1', key: 'c', actor: A, parties: [A, org], acceptBy: '50', terms });
    const cid = contractIdOf('pA', 'c');
    const items = (body: string, event: string): number => w.state.rows('exp').filter((r) => r.actorId === body && r.kind === 'contract' && (r as unknown as { contract: string; event: string }).contract === cid && (r as unknown as { event: string }).event === event).length;
    expect([items(A, 'offered'), items(B, 'offered')]).toEqual([0, 1]);
    w.mustAccept('pA', { schema: 'org-propose-v1', key: 'acc', actor: A, org, action: { kind: 'accept', contract: cid } });
    w.tick(2);
    for (const event of ['accepted', 'activated', 'paid', 'completed']) expect([event, items(A, event), items(B, event)]).toEqual([event, 1, 1]);
    // the organisation offers to A: A, a party itself, hears of it once (as the party it must accept as); B is not told
    const q = proposalIdOf('pA', 'off');
    w.mustAccept('pA', { schema: 'org-propose-v1', key: 'off', actor: A, org, action: { kind: 'offer', contract: { parties: [org, A], acceptBy: '60', terms } } });
    w.tick();
    const cid2 = contractIdOf(org, q);
    const items2 = (body: string): number => w.state.rows('exp').filter((r) => r.actorId === body && r.kind === 'contract' && (r as unknown as { contract: string }).contract === cid2 && (r as unknown as { event: string }).event === 'offered').length;
    expect([items2(A), items2(B)]).toEqual([1, 0]);
  });
});

describe('genesis of a g2 version 10 world (§4)', () => {
  it('the muse rows have the nine-field attention (research notify); config-v1 needs all nine', () => {
    const w = new G2World(PARAMS);
    expect(w.state.get('muse', A)?.attention).toMatchObject({ research: 'notify' });
    const attention = { ...w.state.get('muse', A)!.attention };
    expect(w.accept('pA', { schema: 'config-v1', key: 'a', actor: A, attention: { ...attention, research: 'low' } }).code).toBe('ACCEPTED');
    const { research: _drop, ...eight } = attention;
    expect(w.accept('pA', { schema: 'config-v1', key: 'b', actor: A, attention: eight }).code).toBe('INVALID_DECLARATION');
    w.run('pA', A, experimentOp('heat', { grain: 1 }));
    expect(lastResearch(w.state, A)?.attention).toBe('low');
  });

  it('the fixture world has ten laws, each keyed [method, place]; every site has a grade 0 .. 9', () => {
    const env = makeWorldEnv(G2_SEED, G2_PARAMS, testRegistry());
    const s = genesis(env).state;
    expect(s.rows('law').length).toBe(10);
    expect(s.rows('law').every((l) => s.get('law', [l.method, l.place]) === l)).toBe(true);
    expect(s.rows('site').every((site) => /^[0-9]$/.test(site.grade))).toBe(true);
  });
});

describe('the review in isolation (§8.2, §8.3)', () => {
  it('reads nothing but the body’s rows: a proposal whose steps are evidenced elsewhere is NO_EVIDENCE', () => {
    const { w } = withMill();
    const reasons = reviewOf(w.state, A2, { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: MILL.steps as never });
    expect(reasons).toEqual([{ code: 'NO_EVIDENCE', step: '0', detail: null }]);
    expect(reviewOf(w.state, A, { place: 'centre', inputs: { grain: '9' }, outputs: { ore: '2' }, steps: MILL.steps as never })).toEqual([
      { code: 'DUPLICATE', step: null, detail: { def: defIdOf(inventionIdOf('pA', 'mill')) } },
    ]);
  });
});
