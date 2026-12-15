// Generator g2 version 2 (phase1-rules-m1 §2, §3; phase1-rules-m2 §2, §3):
// Parameters, terrain, settlements, sites, actors, balances, vital, ledger,
// npc / settlement / mind rows and control rows, checked against an independent
// reading of the spec written in the test helpers.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  G1_TABLES,
  G2_TABLES,
  GEN_G1_DIGEST,
  GEN_G2_DIGEST,
  InvalidParamsError,
  RULES_R14V2_DIGEST,
  RULES_R14_DIGEST,
  RuleRegistry,
  R2_RULES,
  R14_RULES,
  UnsupportedVersionError,
  WorldState,
  defaultRegistry,
  genesis,
  makeEnv,
  makeWorldEnv,
  paramsDigestOf,
  validateG2Params,
  validateWorldParams,
} from '../src/index.ts';
import type { G2Params } from '../src/index.ts';
import { G2_PARAMS, G2_SEED, GEN_G2, RULES_R14, RULES_R14V2, T_PARAMS, g2With, indepDraw64, indepLaws, indepLayout, indepSites } from './g2-helpers.ts';
import { G1_PARAMS, G1_SEED, expectRootsConsistent, indepC1, indepH } from './helpers.ts';

const ZERO = '0'.repeat(64);

describe('g2 version 5 digests (phase1-rules-m5 §1)', () => {
  it('genDigest and rulesDigest are the H values of §1, the test alias included', () => {
    expect(GEN_G2_DIGEST).toBe(GEN_G2);
    expect(RULES_R14_DIGEST).toBe(RULES_R14);
    expect(RULES_R14V2_DIGEST).toBe(RULES_R14V2);
    expect(R14_RULES).toMatchObject({ id: 'r14', version: '1', digest: RULES_R14, gen: GEN_G2 });
    expect(GEN_G2).not.toBe(GEN_G1_DIGEST);
  });

  it('g2 versions 1 to 9, r3 to r13 are gone: none of their digests is known any more (phase3-rules-m3 §1)', () => {
    // r11, r12 and r13 ran on g2 version 9: their digests are no longer registered either (phase3-rules-m3 §1)
    for (const id of ['r11', 'r12', 'r13']) {
      expect(defaultRegistry().has(indepH('rules-v1', { id, version: '1' }))).toBe(false);
      expect(() => defaultRegistry().getFor(GEN_G2, indepH('rules-v1', { id, version: '1' }))).toThrow(UnsupportedVersionError);
    }
    for (const [gen, rules] of [['1', 'r3'], ['2', 'r4'], ['3', 'r5'], ['4', 'r6'], ['5', 'r7'], ['6', 'r8'], ['7', 'r9'], ['8', 'r10'], ['9', 'r13']] as const) {
      const g = indepH('gen-v1', { id: 'g2', version: gen });
      const r = indepH('rules-v1', { id: rules, version: '1' });
      expect(GEN_G2_DIGEST).not.toBe(g);
      expect(defaultRegistry().has(r)).toBe(false);
      expect(() => defaultRegistry().getFor(g, r)).toThrow(UnsupportedVersionError);
    }
    // g2-params-v4: the tax was one IntString
    const v4 = { ...JSON.parse(JSON.stringify(G2_PARAMS)), schema: 'g2-params-v4', tax: '1' } as Record<string, any>;
    expect(() => makeWorldEnv(G2_SEED, v4)).toThrow(InvalidParamsError);
    const v3 = { ...JSON.parse(JSON.stringify(G2_PARAMS)), schema: 'g2-params-v3' } as Record<string, any>;
    delete v3['population'];
    delete v3['tax'];
    delete v3['rumour'];
    expect(() => makeWorldEnv(G2_SEED, v3)).toThrow(InvalidParamsError);
    const v2 = { ...JSON.parse(JSON.stringify(G2_PARAMS)), schema: 'g2-params-v2' } as Record<string, any>;
    delete v2['market'];
    delete v2['keep'];
    delete v2['population'];
    delete v2['tax'];
    delete v2['rumour'];
    expect(() => makeWorldEnv(G2_SEED, v2)).toThrow(InvalidParamsError);
    const v1 = { ...JSON.parse(JSON.stringify(G2_PARAMS)), schema: 'g2-params-v1' } as Record<string, any>;
    const { sightRadius: _s, ticksPerStep: _t, restTicks: _r, fatigueRecovery: _f, ...lawsV1 } = v1['laws'] as Record<string, unknown>;
    v1['laws'] = lawsV1;
    expect(() => makeWorldEnv(G2_SEED, v1)).toThrow(InvalidParamsError);
  });
});

describe('g2-params-v5 (phase1-rules-m1 §2, phase1-rules-m2 §2, phase1-rules-m3 §2, phase1-rules-m4 §2, phase1-rules-m5 §2)', () => {
  const clone = (): G2Params => JSON.parse(JSON.stringify(G2_PARAMS)) as G2Params;
  type Mut = (p: Record<string, any>) => void;
  const cases: [string, Mut][] = [
    ['unknown top-level field', (p) => (p['extra'] = '1')],
    ['missing field', (p) => delete p['start']],
    ['wrong schema', (p) => (p['schema'] = 'g2-params-v4')],
    ['missing population', (p) => delete p['population']],
    ['missing tax', (p) => delete p['tax']],
    ['missing rumour', (p) => delete p['rumour']],
    ['unknown population field', (p) => (p['population']['growth'] = '1')],
    ['population without migrateDays', (p) => delete p['population']['migrateDays']],
    ['population start negative', (p) => (p['population']['start'] = '-1')],
    ['grainPerMille not an IntString', (p) => (p['population']['grainPerMille'] = '04')],
    ['birthEveryDays 0', (p) => (p['population']['birthEveryDays'] = '0')],
    ['starveDays 0', (p) => (p['population']['starveDays'] = '0')],
    ['migrateDays 0', (p) => (p['population']['migrateDays'] = '0')],
    ['deathPerMille a number token', (p) => (p['population']['deathPerMille'] = 50)],
    ['count x population.start beyond int64', (p) => (p['population']['start'] = '3074457345618258603')],
    ['tax a string (g2-params-v4)', (p) => (p['tax'] = '1')],
    ['tax head negative', (p) => (p['tax']['head'] = '-1')],
    ['tax without wealthPerMille', (p) => delete p['tax']['wealthPerMille']],
    ['tax with an unknown field', (p) => (p['tax']['coin'] = '1')],
    ['wealthPerMille 1001', (p) => (p['tax']['wealthPerMille'] = '1001')],
    ['wealthPerMille not an IntString', (p) => (p['tax']['wealthPerMille'] = '020')],
    ['cellsPerDay negative', (p) => (p['rumour']['cellsPerDay'] = '-1')],
    ['missing population.max', (p) => delete p['population']['max']],
    ['missing workPerMille', (p) => delete p['population']['workPerMille']],
    ['missing toolWearPerMille', (p) => delete p['population']['toolWearPerMille']],
    ['woodPerBirth negative', (p) => (p['population']['woodPerBirth'] = '-1')],
    ['woodPerBirth not an IntString', (p) => (p['population']['woodPerBirth'] = '05')],
    ['workPerMille negative', (p) => (p['population']['workPerMille'] = '-1')],
    // 3 x max x workPerMille > 2^63 - 1 although 3 x max x 1000 is not
    ['count x max x workPerMille beyond int64', (p) => Object.assign(p['population'], { max: '3074457345618258', workPerMille: '1001' })],
    ['start above max', (p) => Object.assign(p['population'], { start: '101', max: '100' })],
    ['deathPerMille 1001', (p) => (p['population']['deathPerMille'] = '1001')],
    ['migratePerMille 1001', (p) => (p['population']['migratePerMille'] = '1001')],
    // 3 x max x 1000 > 2^63 - 1
    ['count x max x 1000 beyond int64', (p) => (p['population']['max'] = '3074457345618259')],
    // 3 x max x grainPerMille > 2^63 - 1 although 3 x max x 1000 is not
    ['count x max x grainPerMille beyond int64', (p) => Object.assign(p['population'], { max: '3074457345618258', grainPerMille: '1001' })],
    ['unknown rumour field', (p) => (p['rumour']['delay'] = '1')],
    ['missing market', (p) => delete p['market']],
    ['missing keep', (p) => delete p['keep']],
    ['missing stepCost', (p) => delete p['laws']['stepCost']],
    ['stepCost negative', (p) => (p['laws']['stepCost'] = '-1')],
    ['market coin as a resource key', (p) => (p['market']['stock']['coin'] = '1')],
    ['market stock without wood', (p) => delete p['market']['stock']['wood']],
    ['target 0', (p) => (p['market']['target']['ore'] = '0')],
    ['priceMin 0', (p) => (p['market']['priceMin'] = '0')],
    ['price below priceMin', (p) => Object.assign(p['market'], { priceMin: '3' })],
    ['price above priceMax', (p) => Object.assign(p['market'], { priceMax: '29' })],
    ['bidPerMille 0', (p) => (p['market']['bidPerMille'] = '0')],
    ['bidPerMille 1001', (p) => (p['market']['bidPerMille'] = '1001')],
    ['maxTradeQty 0', (p) => (p['market']['maxTradeQty'] = '0')],
    ['unknown market field', (p) => (p['market']['tax'] = '1')],
    // phase2-rules-m4 §2: keep.coin is required, an IntString >= 0; keep has no other extra key
    ['keep without coin', (p) => delete p['keep']['coin']],
    ['keep.coin negative', (p) => (p['keep']['coin'] = '-1')],
    ['keep.coin not an IntString', (p) => (p['keep']['coin'] = 100)],
    ['keep with an unknown resource', (p) => (p['keep']['silver'] = '1')],
    ['keep negative', (p) => (p['keep']['grain'] = '-1')],
    ['g2-params-v7 (no longer accepted)', (p) => (p['schema'] = 'g2-params-v7')],
    ['genesis coin total beyond int64', (p) => (p['market']['coin'] = '3074457345618258603')],
    ['sightRadius 0', (p) => (p['laws']['sightRadius'] = '0')],
    ['ticksPerStep 0', (p) => (p['laws']['ticksPerStep'] = '0')],
    ['restTicks 0', (p) => (p['laws']['restTicks'] = '0')],
    ['fatigueRecovery negative', (p) => (p['laws']['fatigueRecovery'] = '-1')],
    ['missing sightRadius', (p) => delete p['laws']['sightRadius']],
    ['unknown map field', (p) => (p['map']['depth'] = '1')],
    ['width < 8', (p) => (p['map']['width'] = '7')],
    ['height < 8', (p) => (p['map']['height'] = '7')],
    ['width x height > 65536', (p) => Object.assign(p['map'], { width: '257', height: '256' })],
    ['lattice 0', (p) => (p['map']['lattice'] = '0')],
    ['lattice 65', (p) => (p['map']['lattice'] = '65')],
    ['width not an IntString', (p) => (p['map']['width'] = '048')],
    ['ticksPerDay 0', (p) => (p['calendar']['ticksPerDay'] = '0')],
    ['daysPerSeason 0', (p) => (p['calendar']['daysPerSeason'] = '0')],
    ['daysPerYear not a multiple', (p) => (p['calendar']['daysPerYear'] = '100')],
    ['daysPerYear 0', (p) => (p['calendar']['daysPerYear'] = '0')],
    ['count 0', (p) => (p['settlements']['count'] = '0')],
    ['radius 0', (p) => (p['settlements']['radius'] = '0')],
    ['minSpacing < 2 radius + 1', (p) => (p['settlements']['minSpacing'] = '10')],
    ['npcsPerSettlement 0', (p) => (p['npcsPerSettlement'] = '0')],
    ['count x npcs > 1000', (p) => Object.assign(p, { npcsPerSettlement: '334' })],
    ['toolsEvery 0', (p) => (p['start']['toolsEvery'] = '0')],
    ['grain a number token', (p) => (p['start']['grain'] = 6)],
    ['negative law', (p) => (p['laws']['fieldGrowth'] = '-1')],
    ['toolLife 0', (p) => (p['laws']['toolLife'] = '0')],
    ['hungerMax 0', (p) => (p['laws']['hungerMax'] = '0')],
    ['oreSpan 0', (p) => (p['laws']['oreSpan'] = '0')],
    ['oreMin + oreSpan - 1 beyond int64', (p) => Object.assign(p['laws'], { oreMin: '9223372036854775807', oreSpan: '2' })],
    ['genesis grain total beyond int64', (p) => (p['start']['grain'] = '400000000000000000')],
    ['growing season out of range', (p) => (p['laws']['growingSeasons'] = ['0', '4'])],
    ['growing seasons not ascending', (p) => (p['laws']['growingSeasons'] = ['1', '0'])],
    ['growing seasons duplicated', (p) => (p['laws']['growingSeasons'] = ['1', '1'])],
    ['growing season not an IntString', (p) => (p['laws']['growingSeasons'] = ['01'])],
    ['growingSeasons not an array', (p) => (p['laws']['growingSeasons'] = '0')],
    ['unknown law', (p) => (p['laws']['rain'] = '1')],
    ['principal maps to an org', (p) => (p['principals'] = { pA: ['s/0'] })],
    ['principal maps to a missing settlement', (p) => (p['principals'] = { pA: ['n/3/0'] })],
    ['principal maps to a missing NPC', (p) => (p['principals'] = { pA: ['n/0/8'] })],
    ['principal maps to a non-canonical id', (p) => (p['principals'] = { pA: ['n/0/01'] })],
    ['principal with no actors', (p) => (p['principals'] = { pA: [] })],
    ['principal with a duplicate', (p) => (p['principals'] = { pA: ['n/0/0', 'n/0/0'] })],
    ['principal id not an Id', (p) => (p['principals'] = { 'p A': ['n/0/0'] })],
    ['principal id reserved (sys/)', (p) => (p['principals'] = { 'sys/mind': ['n/0/0'] })],
    ['limit 0', (p) => (p['limits']['tickBudget'] = '0')],
    ['unknown limit', (p) => (p['limits']['maxWorld'] = '1')],
  ];

  it('accepts G2 and the boundary values', () => {
    expect(validateG2Params(clone())).toEqual(G2_PARAMS);
    expect(validateWorldParams(clone())).toEqual(G2_PARAMS);
    const ok: Mut[] = [
      (p) => Object.assign(p['map'], { width: '8', height: '8', lattice: '1' }),
      (p) => Object.assign(p['map'], { width: '256', height: '256', lattice: '64' }),
      (p) => (p['laws']['growingSeasons'] = []),
      (p) => (p['laws']['growingSeasons'] = ['3']),
      (p) => (p['principals'] = {}),
      (p) => (p['principals'] = { pA: ['n/2/7', 'n/0/0'] }),
      (p) => Object.assign(p, { npcsPerSettlement: '333' }),
      (p) => Object.assign(p['laws'], { fieldCap: '0', timberGrowth: '0', yieldOre: '0', toolBonus: '0', fatigueRecovery: '0' }),
      (p) => Object.assign(p['laws'], { sightRadius: '1', ticksPerStep: '1', restTicks: '1', stepCost: '0' }),
      (p) => Object.assign(p['market'], { priceMin: '2', priceMax: '30', bidPerMille: '1', maxTradeQty: '1', coin: '0' }),
      (p) => Object.assign(p['market'], { bidPerMille: '1000' }),
      (p) => (p['keep'] = { grain: '0', ore: '0', tools: '0', wood: '0', coin: '0' }),
      (p) => (p['keep']['coin'] = '9223372036854775807'),
      // phase1-rules-m4 §2: the rumour off, per milles at 1000, start = max, the product exactly at 2^63 - 1 or below
      (p) => (p['rumour']['cellsPerDay'] = '0'),
      (p) => (p['population']['workPerMille'] = '0'),
      (p) => Object.assign(p['population'], { toolWearPerMille: '0', woodPerBirth: '0' }),
      (p) => (p['population']['toolWearPerMille'] = '9223372036854775807'), // only toolAcc is stored, and it stays ≤ 999
      (p) => Object.assign(p['population'], { deathPerMille: '1000', migratePerMille: '1000', start: '100', max: '100' }),
      (p) => Object.assign(p['population'], { start: '0', max: '0' }),
      (p) => (p['population']['max'] = '3074457345618258'),
      (p) => (p['tax'] = { head: '0', wealthPerMille: '0' }),
      (p) => (p['tax'] = { head: '5', wealthPerMille: '1000' }),
    ];
    for (const mutate of ok) {
      const p = clone();
      mutate(p);
      expect(validateG2Params(p)).toBe(p);
    }
  });

  it.each(cases)('rejects: %s (stage "params")', (_name, mutate) => {
    const p = clone();
    mutate(p);
    expect(() => validateG2Params(p)).toThrow(InvalidParamsError);
    let error: unknown;
    try {
      makeWorldEnv(G2_SEED, p);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InvalidParamsError);
    expect(error).toMatchObject({ code: 'INVALID_PARAMS', stage: 'params' });
  });

  it('rejects malformed seeds; makeEnv stays g1-only, makeWorldEnv takes both schemas', () => {
    for (const seed of ['', '0'.repeat(63), 'A'.repeat(64)]) expect(() => makeWorldEnv(seed, G2_PARAMS)).toThrow(InvalidParamsError);
    expect(() => makeEnv(G2_SEED, G2_PARAMS)).toThrow(/g1-params-v2/);
    expect(makeWorldEnv(G1_SEED, G1_PARAMS).params).toBe(G1_PARAMS);
  });

  it('a seed for which the settlements cannot be placed is refused with stage "settlements"', () => {
    // three settlements of radius 3 spaced 29 apart cannot fit on a 30 x 30 map (whatever the seed)
    const crowded = g2With({ map: { width: '30', height: '30', lattice: '8' }, settlements: { count: '3', radius: '3', minSpacing: '29' } });
    expect(indepLayout(G2_SEED, crowded)).toBe('settlements');
    const env = makeWorldEnv(G2_SEED, crowded); // the params themselves are valid
    let error: unknown;
    try {
      genesis(env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InvalidParamsError);
    expect(error).toMatchObject({ code: 'INVALID_PARAMS', stage: 'settlements' });
  });
});

describe('generator g2 version 10 on the G2 fixture (phase1-rules-m1 §3, phase1-rules-m2 §3, phase1-rules-m3 §3, phase1-rules-m4 §3, phase3-rules-m3 §4)', () => {
  const env = makeWorldEnv(G2_SEED, G2_PARAMS, defaultRegistry());
  const { state, commit } = genesis(env);
  const layout = indepLayout(G2_SEED, G2_PARAMS);
  if (layout === 'settlements') throw new Error('G2 must place its settlements');

  it('has the g2 version 10 table set (phase1-rules-m2 §3.5, phase1-rules-m3 §3, phase1-rules-m4 §3, phase2-rules-m1 §9, phase3-rules-m3 §4.5)', () => {
    expect(state.tableSet).toBe(G2_TABLES);
    // phase3-rules-m3 §4.5: law
    expect([...G2_TABLES.state]).toEqual(['actor', 'balance', 'body', 'cell', 'law', 'ledger', 'market', 'npc', 'population', 'settlement', 'site', 'vital']);
    // phase3-rules-m1 §3.3: contract; phase3-rules-m2 §4.5: org and proposal; phase3-rules-m3 §4.5: def, finding, invention, know
    expect([...G2_TABLES.control]).toEqual(['authority', 'belief', 'board', 'clock', 'contract', 'counters', 'decision', 'def', 'exp', 'finding', 'inbox', 'invention', 'job', 'know', 'mind', 'muse', 'order', 'org', 'principal', 'proposal', 'rules']);
    expect(Object.keys(state.dump().state)).toEqual([...G2_TABLES.state]);
    expect(Object.keys(state.dump().control)).toEqual([...G2_TABLES.control]);
    expect(G1_TABLES.control).not.toContain('mind');
    expect(G1_TABLES.control).not.toContain('muse');
    expectRootsConsistent(state);
  });

  it('population rows: one per settlement, count = population.start, every counter 0 (incarnated too); no board row (phase1-rules-m4 §3, phase2-rules-m1 §5)', () => {
    expect(state.rows('population')).toEqual(
      ['s/0', 's/1', 's/2'].map((settlementId) => ({ settlementId, count: '100', hungerDays: '0', birthAcc: '0', toolAcc: '0', births: '0', deaths: '0', migratedIn: '0', migratedOut: '0', incarnated: '0' })),
    );
    expect(state.size('board')).toBe(0);
  });

  it('settlement rows: one per placed settlement with its centre and the radius (§3.1)', () => {
    expect(state.rows('settlement')).toEqual(
      layout.centres.map(([x, y], k) => ({ settlementId: `s/${String(k)}`, x: String(x), y: String(y), radius: '5' })),
    );
  });

  it('npc rows: home, controller from the principals, traits drawn per actor (§3.2); mind rows for the internal ones (§3.4)', () => {
    expect(state.size('npc')).toBe(24);
    for (let k = 0; k < 3; k++) {
      for (let i = 0; i < 8; i++) {
        const id = `n/${String(k)}/${String(i)}`;
        const trait = (name: string): string => (indepDraw64(G2_SEED, 'trait', `${id}:${name}`) % 10n).toString();
        const external = id === 'n/0/0' || id === 'n/1/0';
        expect(state.get('npc', id)).toEqual({
          actorId: id,
          home: `s/${String(k)}`,
          controller: external ? 'external' : 'internal',
          traits: { caution: trait('caution'), diligence: trait('diligence'), thrift: trait('thrift') },
        });
        expect(state.get('mind', id)).toEqual(external ? undefined : { actorId: id, thinkAt: '1', intent: null, lastOrder: null }); // phase1-rules-m3 §7.2, §7.5
      }
    }
    expect(state.size('mind')).toBe(22);
    // the traits are not all alike
    expect(new Set(state.rows('npc').map((r) => indepC1(r.traits))).size).toBeGreaterThan(10);
  });

  it('cells: one per cell with the independently computed terrain and passability', () => {
    const names: Record<string, string> = { w: 'water', p: 'plains', f: 'forest', h: 'hills', m: 'mountain' };
    expect(state.size('cell')).toBe(48 * 32);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 48; x++) {
        const letter = layout.rows[y]![x]!;
        const terrain = names[letter]!;
        expect(state.get('cell', `${String(x)},${String(y)}`)).toEqual({
          x: String(x),
          y: String(y),
          terrain,
          passable: terrain !== 'water' && terrain !== 'mountain',
        });
      }
    }
  });

  it('settlements: centres as an independent placement finds them, at least minSpacing apart', () => {
    expect(layout.centres).toHaveLength(3);
    for (const [i, a] of layout.centres.entries()) {
      for (const b of layout.centres.slice(i + 1)) expect(Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]))).toBeGreaterThanOrEqual(11);
    }
    // every NPC of settlement k stands on its centre
    layout.centres.forEach(([x, y], k) => {
      for (let i = 0; i < 8; i++) {
        expect(state.get('body', `n/${String(k)}/${String(i)}`)).toEqual({ actorId: `n/${String(k)}/${String(i)}`, x: String(x), y: String(y), born: '0', end: '1000000000', readyTick: '0' });
      }
    });
  });

  it('sites: exactly the rows of §3.4 (no centre, no water or mountain, nothing outside the regions)', () => {
    const want = indepSites(G2_SEED, G2_PARAMS, layout);
    const have = new Map(state.entries('site').map((e) => [e.key as string, e.row]));
    expect([...have.keys()].sort()).toEqual([...want.keys()].sort());
    for (const [key, row] of want) expect(have.get(key)).toEqual(row);
    for (const [cx, cy] of layout.centres) expect(state.get('site', `${String(cx)},${String(cy)}`)).toBeUndefined();
    const kinds = new Set(state.rows('site').map((s) => s.kind));
    expect([...kinds].sort()).toEqual(['field', 'mine', 'woodlot']);
  });

  it('actors, balances, vital: 3 organisations and 24 people with the starting holdings of §3.5', () => {
    expect(state.size('actor')).toBe(27);
    expect(state.size('body')).toBe(24);
    expect(state.size('balance')).toBe(27 * 5);
    expect(state.size('vital')).toBe(24);
    for (let k = 0; k < 3; k++) {
      expect(state.get('actor', `s/${String(k)}`)).toEqual({ actorId: `s/${String(k)}`, kind: 'org', status: 'active', capabilities: ['trade', 'transfer'] });
      // the organisation holds the market's coin and stock (phase1-rules-m3 §3; the fixture's stock equals its target, §11)
      const org = (r: string): string | undefined => state.get('balance', [`s/${String(k)}`, r])?.qty;
      // g2-params-v8 (phase2-rules-m4 §2): market.coin 2000
      expect([org('coin'), org('grain'), org('ore'), org('tools'), org('wood')]).toEqual(['2000', '40', '10', '4', '20']);
      expect(state.get('market', `s/${String(k)}`)).toEqual({ settlementId: `s/${String(k)}`, prices: { grain: '2', ore: '6', tools: '30', wood: '4' } });
      for (let i = 0; i < 8; i++) {
        const id = `n/${String(k)}/${String(i)}`;
        expect(state.get('actor', id)).toEqual({ actorId: id, kind: 'person', status: 'active', capabilities: ['craft', 'move', 'trade', 'transfer', 'work'] });
        const q = (r: string): string | undefined => state.get('balance', [id, r])?.qty;
        expect([q('grain'), q('coin'), q('tools'), q('ore'), q('wood')]).toEqual(['6', '100', i % 2 === 0 ? '1' : '0', '0', '0']);
        expect(state.get('vital', id)).toEqual({ actorId: id, fatigue: '0', hunger: '0', toolWear: '0' });
      }
    }
  });

  it('ledger: one row per resource whose genesis is the sum of all holdings (§3.6)', () => {
    const sums: Record<string, bigint> = {};
    for (const b of state.rows('balance')) sums[b.resource] = (sums[b.resource] ?? 0n) + BigInt(b.qty);
    // people: 24 × (100 coin, 6 grain) and 12 tools; markets: 3 × (2000 coin, 40 grain, 10 ore, 4 tools, 20 wood)
    expect(sums).toEqual({ coin: 8400n, grain: 264n, ore: 30n, tools: 24n, wood: 60n });
    for (const r of ['coin', 'grain', 'ore', 'tools', 'wood']) {
      expect(state.get('ledger', r)).toEqual({
        resource: r,
        genesis: sums[r]!.toString(),
        // phase3-rules-m3 §4.4: transform among the sources, experiment and transform among the sinks
        sources: { craft: '0', harvest: '0', transform: '0' },
        sinks: { craft: '0', eat: '0', wear: '0', build: '0', experiment: '0', transform: '0' },
      });
    }
  });

  it('laws: exactly the rows of phase3-rules-m3 §4.2 as an independent reading draws them, keyed [method, place]', () => {
    const want = indepLaws(G2_SEED, G2_PARAMS);
    expect(state.rows('law').map((l) => `${l.method},${l.place}`)).toEqual([...want.keys()]);
    for (const [e, row] of want) expect(state.get('law', e.split(','))).toEqual(row);
    expect(want.size).toBe(10);
    // the reference figures of §4.3: seeds "0"×63 + s for s = 1…9 make 8.2 reactions on average (3 to 11), outputs grain
    // 2.1, ore 2.0, tools 1.2, wood 2.9 per world, and a reaction that makes tools in 8 of the 9 worlds
    const counts: number[] = [];
    const outs: Record<string, number> = { grain: 0, ore: 0, tools: 0, wood: 0 };
    let tools = 0;
    for (let i = 1; i <= 9; i++) {
      const laws = [...indepLaws('0'.repeat(63) + String(i), G2_PARAMS).values()];
      counts.push(laws.length);
      for (const l of laws) outs[Object.keys(l.outputs)[0]!]! += 1;
      if (laws.some((l) => 'tools' in l.outputs)) tools += 1;
    }
    expect([Math.min(...counts), Math.max(...counts), counts.reduce((a, b) => a + b, 0)]).toEqual([3, 11, 74]);
    expect(Object.values(outs).map((v) => (v / 9).toFixed(1))).toEqual(['2.1', '2.0', '1.2', '2.9']);
    expect(tools).toBe(8);
  });

  it('belief rows: every internal NPC knows its home market at genesis (phase1-rules-m3 §3)', () => {
    expect(state.size('belief')).toBe(22);
    // the genesis depth (phase1-rules-m3 §4, §7.2), by hand: coin 200; bids max(1, ask·900 div 1000) = 1, 5, 27, 3
    // give 200, 40, 7, 66, each capped at 2·target − stock = 40, 10, 4, 20 (phase1-rules-m5 §4); the ask depth is
    // the stock 40, 10, 4, 20
    const bidDepth = { grain: '40', ore: '10', tools: '4', wood: '20' };
    const askDepth = { grain: '40', ore: '10', tools: '4', wood: '20' };
    for (const n of state.rows('npc')) {
      const home = state.get('settlement', n.home)!;
      const belief = state.get('belief', [n.actorId, n.home]);
      if (n.controller === 'external') expect(belief).toBeUndefined();
      else expect(belief).toEqual({ actorId: n.actorId, settlementId: n.home, x: home.x, y: home.y, prices: { grain: '2', ore: '6', tools: '30', wood: '4' }, bidDepth, askDepth, seenAt: '0' });
    }
  });

  it('control rows as in profile v2 §4.2, with the g2 / r14 digests in the rules row', () => {
    expect(state.get('rules', 'rules')).toEqual({
      id: 'rules',
      gen: GEN_G2,
      rules: RULES_R14,
      params: indepH('params-v1', G2_PARAMS),
      canon: 'c1',
      rng: 'r1',
      effectiveTick: '0',
    });
    expect(state.dump().control['authority']).toEqual([
      // phase3-rules-m1 §3.2: grant null
      [['pA', 'n/0/0'], { principalId: 'pA', actorId: 'n/0/0', ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0', grant: null }],
      [['pB', 'n/1/0'], { principalId: 'pB', actorId: 'n/1/0', ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0', grant: null }],
    ]);
    expect(state.rows('principal')).toEqual([
      { principalId: 'pA', seq: '0' },
      { principalId: 'pB', seq: '0' },
    ]);
    expect(state.get('clock', 'clock')).toEqual({ id: 'clock', tick: '0' });
    expect(state.get('counters', 'counters')).toEqual({ id: 'counters', acceptSeq: '0', enqueueSeq: '0', deltaSeq: '0', incarnations: '0' });
    for (const t of ['decision', 'exp', 'inbox', 'job', 'order'] as const) expect(state.size(t)).toBe(0);
  });

  it('a muse row for every external person, owned by the first principal naming it, no experience yet (phase2-rules-m1 §4.1)', () => {
    const attention = { contract: 'notify', daily: 'low', heard: 'notify', hungerWake: '3', org: 'notify', orderDone: 'notify', orderFailed: 'wake', research: 'notify', routineStopped: 'wake' };
    expect(state.rows('muse')).toEqual([
      { actorId: 'n/0/0', owner: 'pA', expSeq: '0', routine: null, attention },
      { actorId: 'n/1/0', owner: 'pB', expSeq: '0', routine: null, attention },
    ]);
    // two principals naming one actor: the first key in byte order owns it ("Z" < "a"), whatever the object order
    const shared = g2With({ principals: { pb: ['n/0/1'], Za: ['n/0/1', 'n/1/1'], pa: ['n/1/1'] } });
    const g = genesis(makeWorldEnv(G2_SEED, shared, defaultRegistry())).state;
    expect(g.rows('muse').map((m) => [m.actorId, m.owner])).toEqual([
      ['n/0/1', 'Za'],
      ['n/1/1', 'Za'],
    ]);
    expect(g.size('mind')).toBe(22);
  });

  it('commit 0 is the profile v2 §4.3 genesis commit, hashed independently', () => {
    const record = {
      commitNo: '0',
      kind: 'genesis',
      tickBefore: '0',
      tickAfter: '0',
      cutoff: '0',
      input: { seed: G2_SEED, params: G2_PARAMS, gen: GEN_G2, rules: RULES_R14 },
      executed: [],
      deltas: [],
      control: [],
      stateRoot: state.stateRoot,
      controlRoot: state.controlRoot,
      rules: RULES_R14,
    };
    expect(indepC1(commit.record)).toBe(indepC1(record));
    expect(commit.hash).toBe(indepH('commit-v2', ZERO, record));
    expect(state.logHead).toBe(commit.hash);
    // cells, sites, actors, bodies, balances, vital, ledger, npc, settlements, markets, populations, laws
    expect(commit.stateChanges).toHaveLength(48 * 32 + state.size('site') + 27 + 24 + 135 + 24 + 5 + 24 + 3 + 3 + 3 + state.size('law'));
    expect(commit.controlChanges.filter((c) => c.table === 'belief')).toHaveLength(22);
    expect(commit.controlChanges.filter((c) => c.table === 'mind')).toHaveLength(22);
    expect(paramsDigestOf(G2_PARAMS)).toBe(indepH('params-v1', G2_PARAMS));
  });

  it('is deterministic and independent of a different calendar (terrain and settlements depend on map and settlements only)', () => {
    const again = genesis(makeWorldEnv(G2_SEED, JSON.parse(JSON.stringify(G2_PARAMS)))).state;
    expect([again.stateRoot, again.controlRoot, again.logHead]).toEqual([state.stateRoot, state.controlRoot, state.logHead]);
    const t = genesis(makeWorldEnv(G2_SEED, T_PARAMS)).state;
    expect(t.dump().state['cell']).toEqual(state.dump().state['cell']);
    expect(t.rows('body').map((b) => `${b.x},${b.y}`)).toEqual(state.rows('body').map((b) => `${b.x},${b.y}`));
  });
});

describe('generator g2 on small random maps (phase1-rules-m1 §3.1, §3.3 boundaries)', () => {
  const smallArb = fc.record({
    seed: fc.integer({ min: 0, max: 200 }).map((n) => n.toString(16).padStart(64, '0')),
    width: fc.integer({ min: 8, max: 14 }),
    height: fc.integer({ min: 8, max: 14 }),
    lattice: fc.integer({ min: 1, max: 6 }),
    count: fc.integer({ min: 1, max: 3 }),
    radius: fc.integer({ min: 1, max: 2 }),
    extra: fc.integer({ min: 0, max: 2 }),
    lawPerMille: fc.integer({ min: 0, max: 1000 }),
    loss: fc.integer({ min: 0, max: 1000 }),
    maxLawQty: fc.integer({ min: 1, max: 16 }),
  });

  it('property: cells, settlements and sites equal the independent reading, or both refuse placement', () => {
    let placed = 0;
    let refused = 0;
    fc.assert(
      fc.property(smallArb, (a) => {
        const params = g2With({
          map: { width: String(a.width), height: String(a.height), lattice: String(a.lattice) },
          settlements: { count: String(a.count), radius: String(a.radius), minSpacing: String(2 * a.radius + 1 + a.extra) },
          npcsPerSettlement: '2',
          principals: { pA: ['n/0/0'] },
          research: { lawPerMille: String(a.lawPerMille), lawLossPerMille: String(a.loss), maxLawQty: String(a.maxLawQty) },
        });
        const want = indepLayout(a.seed, params);
        const env = makeWorldEnv(a.seed, params);
        if (want === 'settlements') {
          refused += 1;
          expect(() => genesis(env)).toThrow(expect.objectContaining({ stage: 'settlements' }) as Error);
          return;
        }
        placed += 1;
        const state = genesis(env).state;
        const letters: Record<string, string> = { water: 'w', plains: 'p', forest: 'f', hills: 'h', mountain: 'm' };
        const rows: string[] = [];
        for (let y = 0; y < a.height; y++) {
          let line = '';
          for (let x = 0; x < a.width; x++) line += letters[state.get('cell', `${String(x)},${String(y)}`)!.terrain!] ?? '?';
          rows.push(line);
        }
        expect(rows).toEqual(want.rows);
        want.centres.forEach(([x, y], k) => expect(state.get('body', `n/${String(k)}/0`)).toMatchObject({ x: String(x), y: String(y) }));
        const sites = indepSites(a.seed, params, want);
        expect(state.size('site')).toBe(sites.size);
        for (const [key, row] of sites) expect(state.get('site', key)).toEqual(row);
        // phase3-rules-m3 §4.2 with other research Parameters (oq lowered, reactions dropped)
        const laws = indepLaws(a.seed, params);
        expect(state.rows('law').map((l) => `${l.method},${l.place}`)).toEqual([...laws.keys()]);
        for (const [e, row] of laws) expect(state.get('law', e.split(','))).toEqual(row);
      }),
      { numRuns: 120, seed: 20261201 },
    );
    // both outcomes occur, so neither branch is vacuous
    expect(placed).toBeGreaterThan(10);
    expect(refused).toBeGreaterThan(5);
  });
});

describe('table sets are per generator; g1 is untouched', () => {
  it('a g1 world keeps the g1 table set; g1 rows cannot enter a g2-only table and vice versa', () => {
    const g1 = genesis(makeWorldEnv(G1_SEED, G1_PARAMS)).state;
    expect(g1.tableSet).toBe(G1_TABLES);
    expect(Object.keys(g1.dump().state)).toEqual(['actor', 'balance', 'body', 'cell']);
    expect(g1.hasTable('ledger')).toBe(false);
    expect(() => g1.get('ledger', 'grain')).toThrow(/unknown table/);
    expect(() => WorldState.fromRows([{ table: 'site', key: '1,1', row: { x: '1' } }])).toThrow(/unknown table/);
    // the same rows under the g2 set give a different root: the root covers the whole set, empty tables included
    expect(WorldState.empty(G2_TABLES).stateRoot).not.toBe(WorldState.empty().stateRoot);
    expect(WorldState.empty(G2_TABLES).controlRoot).not.toBe(WorldState.empty().controlRoot); // g2 version 2 adds the control table mind
  });

  it('fromRows picks the set the rules row names when none is given', () => {
    const g2 = genesis(makeWorldEnv(G2_SEED, T_PARAMS)).state;
    const rows = Object.entries(g2.dump().state)
      .concat(Object.entries(g2.dump().control))
      .flatMap(([table, list]) => list.map(([key, row]) => ({ table: table as never, key, row })));
    const rebuilt = WorldState.fromRows(rows);
    expect(rebuilt.tableSet).toBe(G2_TABLES);
    expect([rebuilt.stateRoot, rebuilt.controlRoot]).toEqual([g2.stateRoot, g2.controlRoot]);
    expect(() => WorldState.fromRows(rows, undefined, G1_TABLES)).toThrow(/unknown table/);
  });

  it('genesis needs the generating bundle in the registry for that generator', () => {
    expect(() => genesis(makeWorldEnv(G2_SEED, T_PARAMS, new RuleRegistry([R2_RULES])))).toThrow(UnsupportedVersionError);
    expect(() => genesis(makeWorldEnv(G1_SEED, G1_PARAMS, new RuleRegistry([R14_RULES])))).toThrow(UnsupportedVersionError);
    expect(genesis(makeWorldEnv(G2_SEED, T_PARAMS, new RuleRegistry([R14_RULES]))).state.tableSet).toBe(G2_TABLES);
  });
});
