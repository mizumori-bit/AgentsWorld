import { canonicalize, compareUtf8, divNonNeg, draw64, toIntString } from '@mw/canon';
import { CANON_VERSION, RNG_VERSION } from '../params.ts';
import { GEN_G2_DIGEST, RULES_R14_DIGEST } from '../digests.ts';
import { InvalidParamsError } from '../errors.ts';
import type { G2Params, Key, Row, TableName } from '../types.ts';
import { newMuseRow } from '../r14/muse.ts';
import { marketDepth } from '../r14/ops.ts';
import { g2Laws, gradeOf } from './laws.ts';
import { G2_RESOURCES, TRADED, g2Numbers } from './params.ts';

/** Terrain of a g2 cell (phase1-rules-m1 §3.1). */
export type Terrain = 'water' | 'plains' | 'forest' | 'hills' | 'mountain';

/** Initial of each terrain, as `genesis.cells` of a g2 golden spells it (phase1-rules-m1 §8). */
export const TERRAIN_LETTER: { readonly [T in Terrain]: string } = { water: 'w', plains: 'p', forest: 'f', hills: 'h', mountain: 'm' };

/** A settlement centre, in settlement order. */
export type SettlementCentre = { readonly x: bigint; readonly y: bigint; readonly key: string };

/** Everything generator g2 derives from seed and params before it writes rows. */
export type G2Layout = {
  /** Terrain by cell key "x,y". */
  readonly terrain: ReadonlyMap<string, Terrain>;
  /** Settlement centres in settlement order (k = 0, 1, …). */
  readonly centres: readonly SettlementCentre[];
  /** Keys "x,y" of the settlement centres (CRAFT, phase1-rules-m1 §6). */
  readonly centreKeys: ReadonlySet<string>;
};

/** draw64(seed, genDigest(g2), stream, entity, "0", "0") (phase1-rules-m1 §3). */
export function g2Draw(seed: string, stream: string, entity: string): bigint {
  return draw64(seed, GEN_G2_DIGEST, stream, entity, '0', '0');
}

/** Terrain from elevation e and moisture m (phase1-rules-m1 §3.1). */
export function terrainOf(e: bigint, m: bigint): Terrain {
  if (e < 250n) return 'water';
  if (e >= 800n) return 'mountain';
  if (e >= 650n) return 'hills';
  return m >= 550n ? 'forest' : 'plains';
}

/** plains, forest and hills are passable; water and mountain are not. */
export function isPassable(t: Terrain): boolean {
  return t === 'plains' || t === 'forest' || t === 'hills';
}

const cellKey = (x: bigint, y: bigint): string => `${x.toString()},${y.toString()}`;

/**
 * Terrain of every cell (phase1-rules-m1 §3.1): elevation and moisture drawn at
 * the lattice points, bilinearly interpolated in integers (truncating division
 * by L·L), then classified.
 */
export function g2Terrain(seed: string, params: G2Params): Map<string, Terrain> {
  const n = g2Numbers(params);
  const L = n.lattice;
  const nx = divNonNeg(n.width - 1n, L) + 2n;
  const ny = divNonNeg(n.height - 1n, L) + 2n;
  const lattice = (stream: string): Map<string, bigint> => {
    const grid = new Map<string, bigint>();
    for (let i = 0n; i < nx; i += 1n) {
      for (let j = 0n; j < ny; j += 1n) grid.set(cellKey(i, j), g2Draw(seed, stream, cellKey(i, j)) % 1000n);
    }
    return grid;
  };
  const E = lattice('elev');
  const M = lattice('moist');
  const point = (V: ReadonlyMap<string, bigint>, i: bigint, j: bigint): bigint => {
    const v = V.get(cellKey(i, j));
    if (v === undefined) throw new RangeError('lattice point out of range');
    return v;
  };
  const value = (V: ReadonlyMap<string, bigint>, x: bigint, y: bigint): bigint => {
    const i = divNonNeg(x, L);
    const j = divNonNeg(y, L);
    const fx = x % L;
    const fy = y % L;
    const sum =
      (L - fx) * (L - fy) * point(V, i, j) +
      fx * (L - fy) * point(V, i + 1n, j) +
      (L - fx) * fy * point(V, i, j + 1n) +
      fx * fy * point(V, i + 1n, j + 1n);
    return divNonNeg(sum, L * L);
  };
  const out = new Map<string, Terrain>();
  for (let y = 0n; y < n.height; y += 1n) {
    for (let x = 0n; x < n.width; x += 1n) out.set(cellKey(x, y), terrainOf(value(E, x, y), value(M, x, y)));
  }
  return out;
}

function chebyshev(a: SettlementCentre, b: { readonly x: bigint; readonly y: bigint }): bigint {
  const dx = a.x > b.x ? a.x - b.x : b.x - a.x;
  const dy = a.y > b.y ? a.y - b.y : b.y - a.y;
  return dx > dy ? dx : dy;
}

/**
 * Settlement placement (phase1-rules-m1 §3.3): plains cells at least `radius`
 * from every edge, ordered by (draw64("settle","x,y"), C1("x,y") bytes),
 * taken greedily while their Chebyshev distance to every chosen centre is
 * >= minSpacing. Throws InvalidParamsError with stage "settlements" when fewer
 * than `count` can be placed.
 */
export function g2Settlements(seed: string, params: G2Params, terrain: ReadonlyMap<string, Terrain>): SettlementCentre[] {
  const n = g2Numbers(params);
  const candidates: { readonly centre: SettlementCentre; readonly draw: bigint; readonly c1: string }[] = [];
  for (let y = n.radius; y < n.height - n.radius; y += 1n) {
    for (let x = n.radius; x < n.width - n.radius; x += 1n) {
      const key = cellKey(x, y);
      if (terrain.get(key) !== 'plains') continue;
      candidates.push({ centre: { x, y, key }, draw: g2Draw(seed, 'settle', key), c1: canonicalize(key) });
    }
  }
  candidates.sort((a, b) => (a.draw !== b.draw ? (a.draw < b.draw ? -1 : 1) : compareUtf8(a.c1, b.c1)));
  const chosen: SettlementCentre[] = [];
  for (const c of candidates) {
    if (BigInt(chosen.length) >= n.count) break;
    if (chosen.every((s) => chebyshev(s, c.centre) >= n.minSpacing)) chosen.push(c.centre);
  }
  if (BigInt(chosen.length) < n.count) {
    throw new InvalidParamsError(
      `g2-params-v2: only ${String(chosen.length)} of ${n.count.toString()} settlements can be placed for this seed (phase1-rules-m1 §3.3)`,
      'settlements',
    );
  }
  return chosen;
}

const layoutMemo = new WeakMap<G2Params, Map<string, G2Layout>>();

/** Terrain and settlement centres of a g2 world (memoized per params object and seed). */
export function g2Layout(seed: string, params: G2Params): G2Layout {
  let bySeed = layoutMemo.get(params);
  if (bySeed === undefined) {
    bySeed = new Map();
    layoutMemo.set(params, bySeed);
  }
  let layout = bySeed.get(seed);
  if (layout === undefined) {
    const terrain = g2Terrain(seed, params);
    const centres = g2Settlements(seed, params, terrain);
    layout = { terrain, centres, centreKeys: new Set(centres.map((c) => c.key)) };
    bySeed.set(seed, layout);
  }
  return layout;
}

/** One generated row. */
export type G2Row = { readonly table: TableName; readonly key: Key; readonly row: Row };

/** The person actor ids of a g2 world, n/k/i for every settlement k and NPC i. */
export function g2PersonIds(params: G2Params): string[] {
  const n = g2Numbers(params);
  const out: string[] = [];
  for (let k = 0n; k < n.count; k += 1n) for (let i = 0n; i < n.npcs; i += 1n) out.push(`n/${k.toString()}/${i.toString()}`);
  return out;
}

/** The personality traits of an NPC, in field order (phase1-rules-m2 §3.2). */
export const TRAIT_NAMES = ['caution', 'diligence', 'thrift'] as const;

/** traits.<name> = draw64("trait", actorId + ":" + name) mod 10 (phase1-rules-m2 §3.2). */
export function traitsOf(seed: string, actorId: string): { caution: string; diligence: string; thrift: string } {
  const value = (name: string): string => (g2Draw(seed, 'trait', `${actorId}:${name}`) % 10n).toString();
  return { caution: value('caution'), diligence: value('diligence'), thrift: value('thrift') };
}

/**
 * The owner of each external actor (phase2-rules-m1 §4.1): of the principals
 * whose list names it, the first in key byte order.
 */
export function genesisOwners(params: G2Params): Map<string, string> {
  const out = new Map<string, string>();
  const principals = Object.keys(params.principals).sort(compareUtf8);
  for (const p of principals) for (const a of params.principals[p] ?? []) if (!out.has(a)) out.set(a, p);
  return out;
}

/** The actors any principal of the Parameters names: their NPCs are "external" (phase1-rules-m2 §3.2). */
export function externalActors(params: G2Params): Set<string> {
  const out = new Set<string>();
  for (const p of Object.keys(params.principals)) for (const a of params.principals[p] ?? []) out.add(a);
  return out;
}

/**
 * Every genesis row of generator g2 version 10 (phase1-rules-m1 §3 with
 * phase1-rules-m2 §3, phase1-rules-m3 §3, phase1-rules-m4 §3, phase2-rules-m1
 * §4.1, §5, phase3-rules-m3 §4): cells, sites (with their grade), settlements, markets, populations, actors,
 * bodies, npc rows, balances, vital, ledger, the laws, the control rows of profile v2 §4.2, the
 * mind and belief rows (no board rows: they appear with the first rumour) and a
 * muse row for every external person (no experience rows).
 */
export function g2Rows(seed: string, params: G2Params, paramsDigest: string): G2Row[] {
  const n = g2Numbers(params);
  const layout = g2Layout(seed, params);
  const external = externalActors(params);
  const owners = genesisOwners(params);
  const rows: G2Row[] = [];
  // every market starts alike: market.coin and market.stock at market.price
  const genesisDepth = marketDepth((r) => (r === 'coin' ? n.marketCoin : n.stock[r as keyof typeof n.stock]), params.market.price, n.bidPerMille, n.target);

  // cells (§3.2)
  for (let y = 0n; y < n.height; y += 1n) {
    for (let x = 0n; x < n.width; x += 1n) {
      const key = cellKey(x, y);
      const terrain = layout.terrain.get(key);
      if (terrain === undefined) throw new RangeError('terrain missing for a cell');
      rows.push({ table: 'cell', key, row: { x: x.toString(), y: y.toString(), terrain, passable: isPassable(terrain) } });
    }
  }

  const totals = new Map<string, bigint>(G2_RESOURCES.map((r) => [r, 0n]));
  const balance = (actorId: string, resource: string, qty: bigint): void => {
    rows.push({ table: 'balance', key: [actorId, resource], row: { actorId, resource, qty: toIntString(qty) } });
    totals.set(resource, (totals.get(resource) ?? 0n) + qty);
  };

  layout.centres.forEach((centre, index) => {
    const k = BigInt(index);
    const settlement = `s/${k.toString()}`;
    // the settlement (phase1-rules-m2 §3.1)
    rows.push({
      table: 'settlement',
      key: settlement,
      row: { settlementId: settlement, x: centre.x.toString(), y: centre.y.toString(), radius: n.radius.toString() },
    });
    // sites (§3.4): one per plains (not the centre) / forest / hills cell of the region
    for (let y = centre.y - n.radius; y <= centre.y + n.radius; y += 1n) {
      for (let x = centre.x - n.radius; x <= centre.x + n.radius; x += 1n) {
        const key = cellKey(x, y);
        const terrain = layout.terrain.get(key);
        let site: { kind: string; stock: bigint } | null = null;
        if (terrain === 'plains' && key !== centre.key) site = { kind: 'field', stock: divNonNeg(n.fieldCap, 2n) };
        else if (terrain === 'forest') site = { kind: 'woodlot', stock: n.timberCap };
        else if (terrain === 'hills') site = { kind: 'mine', stock: n.oreMin + (g2Draw(seed, 'ore', key) % n.oreSpan) };
        if (site === null) continue;
        rows.push({
          table: 'site',
          key,
          // phase3-rules-m3 §4.1: the grade of the place, fixed from now on
          row: { x: x.toString(), y: y.toString(), kind: site.kind, settlement, stock: toIntString(site.stock), asOfDay: '0', grade: toIntString(gradeOf(seed, key)) },
        });
      }
    }
    // the settlement's organisation (§3.5): no body, all five balances at zero
    // the settlement's organisation runs its market (phase1-rules-m3 §3): coin and stock from the Parameters
    rows.push({ table: 'actor', key: settlement, row: { actorId: settlement, kind: 'org', status: 'active', capabilities: ['trade', 'transfer'] } });
    balance(settlement, 'coin', n.marketCoin);
    for (const r of TRADED) balance(settlement, r, n.stock[r]);
    rows.push({ table: 'market', key: settlement, row: { settlementId: settlement, prices: { ...params.market.price } } });
    // its background population (phase1-rules-m4 §3)
    rows.push({
      table: 'population',
      key: settlement,
      row: { settlementId: settlement, count: toIntString(n.popStart), hungerDays: '0', birthAcc: '0', toolAcc: '0', births: '0', deaths: '0', migratedIn: '0', migratedOut: '0', incarnated: '0' },
    });
    // its NPCs
    for (let i = 0n; i < n.npcs; i += 1n) {
      const actorId = `n/${k.toString()}/${i.toString()}`;
      rows.push({
        table: 'actor',
        key: actorId,
        row: { actorId, kind: 'person', status: 'active', capabilities: ['craft', 'move', 'trade', 'transfer', 'work'] },
      });
      rows.push({
        table: 'body',
        key: actorId,
        row: { actorId, x: centre.x.toString(), y: centre.y.toString(), born: '0', end: '1000000000', readyTick: '0' },
      });
      balance(actorId, 'coin', n.startCoin);
      balance(actorId, 'grain', n.startGrain);
      balance(actorId, 'ore', 0n);
      balance(actorId, 'tools', i % n.toolsEvery === 0n ? 1n : 0n);
      balance(actorId, 'wood', 0n);
      rows.push({ table: 'vital', key: actorId, row: { actorId, fatigue: '0', hunger: '0', toolWear: '0' } });
      // the NPC (phase1-rules-m2 §3.2) and, for an internally controlled one, its mind (§3.4)
      const controller = external.has(actorId) ? 'external' : 'internal';
      rows.push({ table: 'npc', key: actorId, row: { actorId, home: settlement, controller, traits: traitsOf(seed, actorId) } });
      if (controller === 'external') {
        // the body of an external Muse (phase2-rules-m1 §4.1)
        const owner = owners.get(actorId);
        if (owner === undefined) throw new RangeError(`external actor ${actorId} has no owner`);
        rows.push({ table: 'muse', key: actorId, row: newMuseRow(actorId, owner) });
      }
      if (controller === 'internal') {
        rows.push({ table: 'mind', key: actorId, row: { actorId, thinkAt: '1', intent: null, lastOrder: null } });
        // an internal NPC knows its home market from the start, with its genesis prices and depth (phase1-rules-m3 §3, §7.2)
        rows.push({
          table: 'belief',
          key: [actorId, settlement],
          row: {
            actorId,
            settlementId: settlement,
            x: centre.x.toString(),
            y: centre.y.toString(),
            prices: { ...params.market.price },
            ...genesisDepth,
            seenAt: '0',
          },
        });
      }
    }
  });

  // resource ledger (§3.6): genesis = the holdings of every actor at genesis
  for (const resource of G2_RESOURCES) {
    rows.push({
      table: 'ledger',
      key: resource,
      row: {
        resource,
        genesis: toIntString(totals.get(resource) ?? 0n),
        // phase3-rules-m3 §4.4: transform and experiment
        sources: { craft: '0', harvest: '0', transform: '0' },
        sinks: { craft: '0', eat: '0', wear: '0', build: '0', experiment: '0', transform: '0' },
      },
    });
  }

  // the laws (phase3-rules-m3 §4.2): one row per (method, kind of place) with a reaction, key [method, place]
  for (const law of g2Laws(seed, params)) rows.push({ table: 'law', key: [law.method, law.place], row: law });

  // control domain (§3.7, profile v2 §4.2)
  for (const principalId of Object.keys(params.principals)) {
    for (const actorId of params.principals[principalId] ?? []) {
      rows.push({
        table: 'authority',
        key: [principalId, actorId],
        // g2 version 9 (phase3-rules-m1 §3.2): grant null
        row: { principalId, actorId, ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0', grant: null },
      });
    }
    rows.push({ table: 'principal', key: principalId, row: { principalId, seq: '0' } });
  }
  rows.push({ table: 'clock', key: 'clock', row: { id: 'clock', tick: '0' } });
  rows.push({ table: 'counters', key: 'counters', row: { id: 'counters', acceptSeq: '0', enqueueSeq: '0', deltaSeq: '0', incarnations: '0' } });
  rows.push({
    table: 'rules',
    key: 'rules',
    row: {
      id: 'rules',
      gen: GEN_G2_DIGEST,
      rules: RULES_R14_DIGEST,
      params: paramsDigest,
      canon: CANON_VERSION,
      rng: RNG_VERSION,
      effectiveTick: '0',
    },
  });
  return rows;
}
