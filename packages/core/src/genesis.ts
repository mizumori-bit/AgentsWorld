import { bit } from '@mw/canon';
import { GEN_G2_DIGEST, RULES_R6_DIGEST } from './digests.ts';
import { g2Rows } from './g2/generate.ts';
import { CANON_VERSION, GEN_G1_DIGEST, RNG_VERSION, RULES_R2_DIGEST, isG2Params, paramsDigestOf, validateEnv } from './params.ts';
import { commitHashOf } from './records.ts';
import { G1_TABLES, G2_TABLES, WorldState, ZERO_HASH } from './state.ts';
import type { CValue } from '@mw/canon';
import type {
  ActorRow,
  CellRow,
  CommitBundle,
  CommitRecord,
  Domain,
  G1Params,
  Key,
  Row,
  RowChange,
  TableName,
  TableSet,
  WorldEnv,
} from './types.ts';

export type GenesisRow = { readonly table: TableName; readonly key: Key; readonly row: Row };

/**
 * One cell of generator g1 (profile §4.2). Row y=0 is always passable; for
 * y>=1 the cell is passable iff bit(seed, genDigest, "terrain", "x,y", "0", "0") == 0.
 * Each cell depends only on its own local draw, never on evaluation order.
 */
export function g1Cell(seed: string, x: bigint, y: bigint): CellRow {
  const entity = `${x.toString()},${y.toString()}`;
  const passable = y === 0n ? true : bit(seed, GEN_G1_DIGEST, 'terrain', entity, '0', '0') === 0n;
  return { x: x.toString(), y: y.toString(), passable };
}

function actorRow(actorId: string): ActorRow {
  return actorId === 'G'
    ? { actorId, kind: 'org', status: 'active', capabilities: ['transfer'] }
    : { actorId, kind: 'person', status: 'active', capabilities: ['move', 'transfer'] };
}

/** Every genesis row of generator g1 for the given seed and params (row-major cell order). */
export function g1Rows(seed: string, params: G1Params): GenesisRow[] {
  const rows: GenesisRow[] = [];
  const width = BigInt(params.width);
  const height = BigInt(params.height);

  // state domain
  for (let y = 0n; y < height; y += 1n) {
    for (let x = 0n; x < width; x += 1n) {
      const cell = g1Cell(seed, x, y);
      rows.push({ table: 'cell', key: `${cell.x},${cell.y}`, row: cell });
    }
  }
  for (const actorId of ['A', 'B', 'G']) rows.push({ table: 'actor', key: actorId, row: actorRow(actorId) });
  rows.push({
    table: 'body',
    key: 'A',
    row: { actorId: 'A', x: '0', y: '0', born: '0', end: params.lifespanEnd },
  });
  rows.push({
    table: 'body',
    key: 'B',
    row: { actorId: 'B', x: '1', y: '0', born: '0', end: params.lifespanEnd },
  });
  for (const actorId of ['A', 'B', 'G'] as const) {
    rows.push({
      table: 'balance',
      key: [actorId, params.resource],
      row: { actorId, resource: params.resource, qty: params.balances[actorId] },
    });
  }

  // control domain
  for (const principalId of Object.keys(params.principals)) {
    for (const actorId of params.principals[principalId] ?? []) {
      rows.push({
        table: 'authority',
        key: [principalId, actorId],
        row: { principalId, actorId, ops: ['cancel', 'command'], fromTick: '0', untilTick: null, revision: '0' },
      });
    }
  }
  rows.push({ table: 'clock', key: 'clock', row: { id: 'clock', tick: '0' } });
  for (const principalId of Object.keys(params.principals)) {
    rows.push({ table: 'principal', key: principalId, row: { principalId, seq: '0' } });
  }
  rows.push({
    table: 'counters',
    key: 'counters',
    row: { id: 'counters', acceptSeq: '0', enqueueSeq: '0', deltaSeq: '0' },
  });
  rows.push({
    table: 'rules',
    key: 'rules',
    row: {
      id: 'rules',
      gen: GEN_G1_DIGEST,
      rules: RULES_R2_DIGEST,
      params: paramsDigestOf(params),
      canon: CANON_VERSION,
      rng: RNG_VERSION,
      effectiveTick: '0',
    },
  });
  return rows;
}

function allRowsAsChanges(state: WorldState, domain: Domain): RowChange[] {
  const out: RowChange[] = [];
  for (const table of state.tableSet[domain]) {
    for (const e of state.entries(table)) out.push({ table, key: e.key, before: null, after: e.row });
  }
  return out;
}

/** Seal commit 0 (profile v2 §4.3) over generated rows. */
function sealGenesis(
  env: WorldEnv,
  rows: readonly GenesisRow[],
  tableSet: TableSet,
  gen: string,
  rules: string,
): { state: WorldState; commit: CommitBundle } {
  const built = WorldState.fromRows(rows, undefined, tableSet);
  const record: CommitRecord = {
    commitNo: '0',
    kind: 'genesis',
    tickBefore: '0',
    tickAfter: '0',
    cutoff: '0',
    input: {
      seed: env.seed,
      params: env.params as unknown as CValue,
      gen,
      rules,
    },
    executed: [],
    deltas: [],
    control: [],
    stateRoot: built.stateRoot,
    controlRoot: built.controlRoot,
    rules,
  };
  const hash = commitHashOf(ZERO_HASH, record);
  const state = built.withHead(0n, hash);
  return {
    state,
    commit: {
      record,
      hash,
      prevHash: ZERO_HASH,
      deltas: [],
      stateChanges: allRowsAsChanges(state, 'state'),
      controlChanges: allRowsAsChanges(state, 'control'),
    },
  };
}

/**
 * Generate the world (commit 0). The generator is chosen by the Parameters:
 * `g1-params-v2` → generator g1 version 2 under rule bundle r2 version 1
 * (profile v2 §4); `g2-params-v4` → generator g2 version 4 under rule bundle
 * r6 version 1 (phase1-rules-m1 §3, phase1-rules-m2 §3, phase1-rules-m3 §3). The registry must know that bundle for
 * that generator (UnsupportedVersionError otherwise). Invalid seed or params,
 * and a g2 seed for which the settlements cannot be placed, throw
 * InvalidParamsError (its `stage` says which).
 */
export function genesis(env: WorldEnv): { state: WorldState; commit: CommitBundle } {
  validateEnv(env);
  const params = env.params;
  if (isG2Params(params)) {
    env.registry.getFor(GEN_G2_DIGEST, RULES_R6_DIGEST);
    return sealGenesis(env, g2Rows(env.seed, params, paramsDigestOf(params)), G2_TABLES, GEN_G2_DIGEST, RULES_R6_DIGEST);
  }
  env.registry.getFor(GEN_G1_DIGEST, RULES_R2_DIGEST);
  return sealGenesis(env, g1Rows(env.seed, params), G1_TABLES, GEN_G1_DIGEST, RULES_R2_DIGEST);
}
