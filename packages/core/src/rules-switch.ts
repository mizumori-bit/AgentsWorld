import { isHex64, toIntString } from '@mw/canon';
import { assertEnvMatches, clockOf, countersOf, rulesRowOf, sealCommit } from './records.ts';
import type { WorldState } from './state.ts';
import type { SwitchRulesResult, WorldEnv } from './types.ts';

/**
 * Switch the active rule bundle (profile §11.1). Checks run in the profile's
 * order. A rejection records nothing; success seals one `kind:"rules"` commit
 * that changes only the `rules` row. The tick does not advance and no state
 * row, delta or acceptSeq changes. Pure: `state` is not modified.
 *
 * The registry is consulted for the world's own generator family
 * (phase1-rules-m1 §1, §9): a digest registered only for another generator
 * (r3 in a g1 world, r2 in a g2 world) is UNSUPPORTED_VERSION like an
 * unregistered one.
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
  // 4. quiescent point only: no live order may be interpreted by two bundles
  if (state.liveOrderCount() > 0) return { code: 'NOT_QUIESCENT', detail: 'there are pending or waiting orders' };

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
