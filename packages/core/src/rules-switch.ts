import { isHex64, toIntString } from '@mw/canon';
import { assertEnvMatches, clockOf, countersOf, rulesRowOf, sealCommit } from './records.ts';
import type { WorldState } from './state.ts';
import type { Env, SwitchRulesResult } from './types.ts';

/**
 * Switch the active rule bundle (profile §11.1). Checks run in the profile's
 * order. A rejection records nothing; success seals one `kind:"rules"` commit
 * that changes only the `rules` row. The tick does not advance and no state
 * row, delta or acceptSeq changes. Pure: `state` is not modified.
 */
export function switchRules(state: WorldState, env: Env, newRulesDigest: string): SwitchRulesResult {
  assertEnvMatches(state, env);

  // 1. shape
  if (!isHex64(newRulesDigest)) return { code: 'INVALID_DECLARATION', detail: 'rules digest must be a Hex64' };
  // 2. the target bundle must be known
  if (!env.registry.has(newRulesDigest)) {
    return { code: 'UNSUPPORTED_VERSION', detail: `no rule implementation registered for ${newRulesDigest}` };
  }
  // 3. nothing to do
  const rules = rulesRowOf(state);
  if (rules.rules === newRulesDigest) return { code: 'NO_CHANGE', detail: 'the rule bundle is already active' };
  // 4. quiescent point only: no live order may be interpreted by two bundles
  for (const order of state.rows('order')) {
    if (order.status === 'pending' || order.status === 'waiting') {
      return { code: 'NOT_QUIESCENT', detail: 'there are pending or waiting orders' };
    }
  }

  // 5. switch
  const tick = BigInt(clockOf(state).tick);
  const tickStr = toIntString(tick);
  const draft = state.edit();
  draft.put('rules', 'rules', { ...rules, rules: newRulesDigest, effectiveTick: toIntString(tick + 1n) });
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
