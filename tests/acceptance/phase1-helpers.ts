// Helpers of the Phase 1 observation tests (phase1-observation §4): G2 worlds advanced with
// core's simulate, and the test-only forks of the shock tests.
import { readFileSync } from 'node:fs';
import { genesis, makeWorldEnv, simulate } from '@mw/core';
import type { G2Env, G2Params, WorldState } from '@mw/core';

export const G2_PARAMS = JSON.parse(readFileSync(new URL('../../fixtures/g2/params.json', import.meta.url), 'utf8')) as G2Params;
export const G2_SEED = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
export const TICKS_PER_DAY = BigInt(G2_PARAMS.calendar.ticksPerDay);
export const DAYS_PER_YEAR = Number(G2_PARAMS.calendar.daysPerYear);

/** The seed written as 64 hex digits of a small number (1 is the G2 fixture seed). */
export function seedHex(n: number): string {
  return n.toString(16).padStart(64, '0');
}

export function g2Env(seed: string = G2_SEED, params: G2Params = G2_PARAMS): G2Env {
  return makeWorldEnv(seed, params) as G2Env;
}

/** The world of `env` after `days` world-days of simulate (no commits). */
export function worldAtDay(env: G2Env, days: number): WorldState {
  let state = genesis(env).state;
  for (let d = 0; d < days; d++) state = simulate(state, env, TICKS_PER_DAY);
  return state;
}

export type Shock = 'grain' | 'population' | 'coin';

/**
 * A TEST-ONLY fork of `state` (phase1-observation §1: "試験専用に作った状態… 正式の世界の操作ではない"):
 *  - grain: every market's and every NPC's grain set to 0 (shock a);
 *  - population: every settlement's background population set to 1 (shock b);
 *  - coin: every market's coin set to 0 (shock c).
 * The rows that keep the conservation laws are adjusted with the removal, so that the
 * invariants still hold on the fork: the removed resource leaves through the ledger's
 * `genesis` (which may become negative), the removed people through `deaths`.
 */
export function fork(state: WorldState, shock: Shock): WorldState {
  const draft = state.edit();
  const settlements = new Set(state.rows('settlement').map((s) => s.settlementId));
  const persons = new Set(state.rows('npc').map((n) => n.actorId));
  const take = (resource: string, holders: ReadonlySet<string>): void => {
    let removed = 0n;
    for (const b of state.rows('balance')) {
      if (b.resource !== resource || !holders.has(b.actorId)) continue;
      removed += BigInt(b.qty);
      draft.put('balance', [b.actorId, resource], { ...b, qty: '0' });
    }
    const ledger = state.get('ledger', resource);
    if (ledger === undefined) throw new Error(`no ledger row for ${resource}`);
    draft.put('ledger', resource, { ...ledger, genesis: (BigInt(ledger.genesis) - removed).toString() });
  };
  if (shock === 'grain') take('grain', new Set([...settlements, ...persons]));
  if (shock === 'coin') take('coin', settlements);
  if (shock === 'population') {
    for (const p of state.rows('population')) {
      const removed = BigInt(p.count) - 1n;
      draft.put('population', p.settlementId, { ...p, count: '1', deaths: (BigInt(p.deaths) + removed).toString() });
    }
  }
  return draft.build();
}
