import { RULES_R1_DIGEST } from '../params.ts';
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
