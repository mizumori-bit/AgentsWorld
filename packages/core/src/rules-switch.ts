import { isHex64, toIntString } from '@mw/canon';
import { SYSTEM_PRINCIPAL_PREFIX } from './params-common.ts';
import { assertEnvMatches, clockOf, countersOf, rulesRowOf, sealCommit } from './records.ts';
import { MIND_ISSUER } from './r10/mind.ts';
import { ROUTINE_ISSUER, orderEndedExp } from './r10/muse.ts';
import type { WorldState } from './state.ts';
import type { SwitchRulesResult, WorldEnv } from './types.ts';

/**
 * Switch the active rule bundle (profile §11.1). Checks run in the profile's
 * order. A rejection records nothing; success seals one `kind:"rules"` commit.
 * The tick does not advance and no state row, delta or acceptSeq changes.
 * Pure: `state` is not modified.
 *
 * The registry is consulted for the world's own generator family
 * (phase1-rules-m1 §1, §9): a digest registered only for another generator
 * (r10 in a g1 world, r2 in a g2 world) is UNSUPPORTED_VERSION like an
 * unregistered one.
 *
 * Mind orders (phase1-rules-m2 §11): the quiescence check counts only the
 * orders of principals (issuer[0] not starting with "sys/"); a successful
 * switch cancels, in the same commit, every live mind order — status
 * "cancelled", reason "RULES_SWITCHED", resultTick = tick, its pending stage
 * jobs "cancelled" — and sets that NPC's mind.thinkAt = tick + 1, so that it
 * thinks again under the new bundle. Live routine orders (issuer "sys/routine",
 * phase2-rules-m1 §12) are not counted either and end the same way; their
 * routine (muse.routine) stays, so the routine phase makes a new order under
 * the new bundle from the next tick. An order so cancelled whose actor has a
 * muse row gets its "order" experience item (phase2-rules-m1 §4.3).
 */
export function switchRules(state: WorldState, env: WorldEnv, newRulesDigest: string): SwitchRulesResult {
  assertEnvMatches(state, env);
  const rules = rulesRowOf(state);

  // 1. shape
  if (!isHex64(newRulesDigest)) return { code: 'INVALID_DECLARATION', detail: 'rules digest must be a Hex64' };
  // 2. the target bundle must be known for this world's generator
  if (!env.registry.hasFor(rules.gen, newRulesDigest)) {
    return { code: 'UNSUPPORTED_VERSION', detail: `no rule implementation registered for ${newRulesDigest}` };
  }
  // 3. nothing to do
  if (rules.rules === newRulesDigest) return { code: 'NO_CHANGE', detail: 'the rule bundle is already active' };
  // 4. quiescent point: no live order of a principal may be interpreted by two bundles
  if (state.liveOrderCount() - state.liveOrderCountOfPrincipalsWithPrefix(SYSTEM_PRINCIPAL_PREFIX) > 0) {
    return { code: 'NOT_QUIESCENT', detail: 'there are pending or waiting orders' };
  }

  // 5. switch; live mind orders end here and their NPCs think again at the next tick
  const tick = BigInt(clockOf(state).tick);
  const tickStr = toIntString(tick);
  const draft = state.edit();
  draft.put('rules', 'rules', { ...rules, rules: newRulesDigest, effectiveTick: toIntString(tick + 1n) });
  if (state.liveOrderCountOfPrincipalsWithPrefix(MIND_ISSUER) + state.liveOrderCountOfPrincipalsWithPrefix(ROUTINE_ISSUER) > 0) {
    const cancelled = new Set<string>();
    for (const order of state.rows('order')) {
      const issuer = order.issuer[0];
      if ((issuer !== MIND_ISSUER && issuer !== ROUTINE_ISSUER) || (order.status !== 'pending' && order.status !== 'waiting')) continue;
      const ended = { ...order, status: 'cancelled' as const, reason: 'RULES_SWITCHED', resultTick: tickStr };
      draft.put('order', order.orderId, ended);
      cancelled.add(order.orderId);
      if (draft.tableSet.control.includes('muse')) orderEndedExp(draft, ended, tick);
      if (issuer !== MIND_ISSUER) continue;
      const mind = state.get('mind', order.actorId);
      if (mind !== undefined) draft.put('mind', order.actorId, { ...mind, thinkAt: toIntString(tick + 1n) });
    }
    for (const ref of state.pendingJobs()) {
      const job = state.get('job', ref.key);
      if (job !== undefined && job.kind === 'stage' && cancelled.has(job.orderId)) draft.put('job', job.jobId, { ...job, status: 'cancelled' });
    }
  }
  const sealed = sealCommit(state, draft, {
    kind: 'rules',
    tickBefore: tickStr,
    tickAfter: tickStr,
    cutoff: countersOf(state).acceptSeq,
    input: { rules: newRulesDigest },
    executed: [],
    deltas: [],
  });
  return { code: 'RULES_SWITCHED', state: sealed.state, commit: sealed.commit };
}
