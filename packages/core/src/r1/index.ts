import { RULES_R1V2_DIGEST, RULES_R1_DIGEST } from '../params.ts';
import type { RuleSet } from '../registry.ts';
import { acceptR1 } from './accept.ts';
import { tickR1 } from './tick.ts';

/** Rule bundle r1 version 1. */
export const R1_RULES: RuleSet = Object.freeze({
  id: 'r1',
  version: '1',
  digest: RULES_R1_DIGEST,
  accept: acceptR1,
  tick: tickR1,
});

/**
 * Test-only alias: r1 version 2 (profile §11.1). Identical meaning under a
 * different digest, so that rule switching can be exercised. It is NOT part of
 * `defaultRegistry()`; tests and reference tooling register it explicitly.
 */
export const R1V2_RULES: RuleSet = Object.freeze({
  id: 'r1',
  version: '2',
  digest: RULES_R1V2_DIGEST,
  accept: acceptR1,
  tick: tickR1,
});
