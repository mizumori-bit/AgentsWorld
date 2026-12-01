import { GEN_G1_DIGEST, RULES_R2V2_DIGEST, RULES_R2_DIGEST } from '../digests.ts';
import type { RuleSet } from '../registry.ts';
import { acceptR2 } from './accept.ts';
import { advanceR2, tickR2 } from './tick.ts';

/** Rule bundle r2 version 1 (profile v2 §6, §7). */
export const R2_RULES: RuleSet = Object.freeze({
  id: 'r2',
  version: '1',
  digest: RULES_R2_DIGEST,
  gen: GEN_G1_DIGEST,
  accept: acceptR2,
  tick: tickR2,
  advance: advanceR2,
});

/**
 * Test-only alias: r2 version 2 (profile §11.1). Identical meaning under a
 * different digest, so that rule switching can be exercised. It is NOT part of
 * `defaultRegistry()`; tests and reference tooling register it explicitly.
 */
export const R2V2_RULES: RuleSet = Object.freeze({
  id: 'r2',
  version: '2',
  digest: RULES_R2V2_DIGEST,
  gen: GEN_G1_DIGEST,
  accept: acceptR2,
  tick: tickR2,
  advance: advanceR2,
});
