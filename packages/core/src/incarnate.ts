import { INT64_MAX, isId, toIntString } from '@mw/canon';
import { InvariantError } from './errors.ts';
import { traitsOf } from './g2/generate.ts';
import { G2_RESOURCES, g2Numbers } from './g2/params.ts';
import { isSystemPrincipal } from './params-common.ts';
import { isG2Params } from './params.ts';
import { WorkingCopy } from './r2/ops.ts';
import { appendExp, newMuseRow } from './r11/muse.ts';
import { assertEnvMatches, clockOf, countersOf, rulesRowOf, sealCommit } from './records.ts';
import type { WorldState } from './state.ts';
import type { DeltaRecord, IncarnateResult, WorldEnv } from './types.ts';

/** The capabilities of an incarnated person (phase2-rules-m1 §5). */
const CAPABILITIES = ['craft', 'move', 'trade', 'transfer', 'work'] as const;

/**
 * Incarnation, an operator's admin operation (phase2-rules-m1 §5): one person of
 * the background population of `settlementId` becomes the body of an external
 * Muse acting as `principalId`. The tick does not advance. Checks, in order:
 *
 *  1. principalId an Id not starting with "sys/", settlementId an Id → else INVALID_DECLARATION;
 *  2. no such settlement (or a world without settlements) → NOT_AVAILABLE;
 *  3. the principal already owns a muse row whose actor is active → ALREADY_INCARNATE;
 *  4. the settlement's population is 0 → NO_POPULATION;
 *  5. INCARNATED: n = ++counters.incarnations, actor "m/" + n — population count − 1 and
 *     incarnated + 1; a person actor, its body at the settlement centre (born t, end min(t +
 *     lifespanTicks, 2^63 − 1)), five balances of 0, vital 0, an external npc row with drawn traits;
 *     command and cancel authority from t + 1; the principal's row if it has none; its muse
 *     row with the "born" experience item.
 *
 * Success seals one `kind:"incarnate"` commit with input {principalId, settlementId},
 * cutoff = acceptSeq and one delta of class "S" (cause "sys/incarnate/" + n) holding the
 * state changes; a rejection records nothing. Pure: `state` is not modified.
 */
export function incarnate(state: WorldState, env: WorldEnv, principalId: string, settlementId: string): IncarnateResult {
  assertEnvMatches(state, env);
  // 1. shape
  if (typeof principalId !== 'string' || !isId(principalId) || isSystemPrincipal(principalId)) {
    return { code: 'INVALID_DECLARATION', detail: 'principalId must be an Id that does not start with "sys/"' };
  }
  if (typeof settlementId !== 'string' || !isId(settlementId)) return { code: 'INVALID_DECLARATION', detail: 'settlementId must be an Id' };
  // 2. the settlement
  const params = env.params;
  if (!isG2Params(params)) return { code: 'NOT_AVAILABLE', detail: 'this world has no settlements' };
  const settlement = state.get('settlement', settlementId);
  if (settlement === undefined) return { code: 'NOT_AVAILABLE', detail: 'no such settlement' };
  // 3. one living body per Muse
  for (const muse of state.rows('muse')) {
    if (muse.owner === principalId && state.get('actor', muse.actorId)?.status === 'active') {
      return { code: 'ALREADY_INCARNATE', detail: 'the principal already has a living body' };
    }
  }
  // 4. somebody to become the body
  const population = state.get('population', settlementId);
  if (population === undefined) throw new InvariantError(`settlement ${settlementId} has no population row`);
  if (BigInt(population.count) === 0n) return { code: 'NO_POPULATION', detail: 'the settlement has no background population' };

  // 5. incarnate
  const n = g2Numbers(params);
  const t = BigInt(clockOf(state).tick);
  const tStr = toIntString(t);
  const counters = countersOf(state);
  const k = BigInt(counters.incarnations ?? '0') + 1n;
  const actorId = `m/${k.toString()}`;
  const jobId = `sys/incarnate/${k.toString()}`;
  if (state.get('actor', actorId) !== undefined) throw new InvariantError(`actor ${actorId} already exists`);
  const draft = state.edit();

  // the state rows, as one delta
  const work = new WorkingCopy(draft);
  work.put('population', settlementId, {
    ...population,
    count: toIntString(BigInt(population.count) - 1n),
    incarnated: toIntString(BigInt(population.incarnated) + 1n),
  });
  work.put('actor', actorId, { actorId, kind: 'person', status: 'active', capabilities: [...CAPABILITIES] });
  // end = min(t + lifespanTicks, 2^63 − 1) (phase2-rules-m1 §12)
  const end = t + n.lifespanTicks < INT64_MAX ? t + n.lifespanTicks : INT64_MAX;
  work.put('body', actorId, { actorId, x: settlement.x, y: settlement.y, born: tStr, end: toIntString(end), readyTick: '0' });
  for (const resource of G2_RESOURCES) work.put('balance', [actorId, resource], { actorId, resource, qty: '0' });
  work.put('vital', actorId, { actorId, fatigue: '0', hunger: '0', toolWear: '0' });
  work.put('npc', actorId, { actorId, home: settlementId, controller: 'external', traits: traitsOf(env.seed, actorId) });
  const changes = work.diff();
  work.applyTo(draft);
  const deltaSeq = toIntString(BigInt(counters.deltaSeq) + 1n);
  const delta: DeltaRecord = {
    deltaSeq,
    tick: tStr,
    execIndex: '0',
    class: 'S',
    cause: { jobId, orderId: null, stage: null },
    rules: rulesRowOf(state).rules,
    ops: [],
    changes,
    rng: [],
  };

  // the control rows
  draft.put('authority', [principalId, actorId], {
    principalId,
    actorId,
    ops: ['cancel', 'command'],
    fromTick: toIntString(t + 1n),
    untilTick: null,
    revision: '0',
    grant: null,
  });
  if (state.get('principal', principalId) === undefined) draft.put('principal', principalId, { principalId, seq: '0' });
  draft.put('muse', actorId, newMuseRow(actorId, principalId));
  appendExp(draft, actorId, { kind: 'born', settlementId, x: settlement.x, y: settlement.y }, tStr);
  draft.put('counters', 'counters', { ...counters, deltaSeq, incarnations: toIntString(k) });

  const sealed = sealCommit(state, draft, {
    kind: 'incarnate',
    tickBefore: tStr,
    tickAfter: tStr,
    cutoff: counters.acceptSeq,
    input: { principalId, settlementId },
    executed: [{ jobId, outcome: 'ok', reason: null, deltaSeq }],
    deltas: [delta],
  });
  return { code: 'INCARNATED', state: sealed.state, commit: sealed.commit, actorId };
}
