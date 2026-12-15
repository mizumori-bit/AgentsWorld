import { H } from '@mw/canon';

// Generator and rule-bundle digests of every family this build implements.
// Kept in a module of their own (depending on @mw/canon only) so that the state,
// params and rules modules can all name them without import cycles.

/** genDigest = H("gen-v1", {"id":"g1","version":"2"}) — generator g1 version 2 (profile v2 §3). */
export const GEN_G1_DIGEST: string = H('gen-v1', { id: 'g1', version: '2' });
/** rulesDigest = H("rules-v1", {"id":"r2","version":"1"}) — the bundle g1 worlds are generated under. */
export const RULES_R2_DIGEST: string = H('rules-v1', { id: 'r2', version: '1' });
/**
 * Test-only alias bundle: H("rules-v1", {"id":"r2","version":"2"}) (profile §11.1).
 * Same meaning as r2 version 1; registered only by tests and reference tooling.
 */
export const RULES_R2V2_DIGEST: string = H('rules-v1', { id: 'r2', version: '2' });

/**
 * genDigest = H("gen-v1", {"id":"g2","version":"10"}) — generator g2 version 10
 * (phase3-rules-m3 §1). Versions 1–9 of g2 are not implemented any more.
 */
export const GEN_G2_DIGEST: string = H('gen-v1', { id: 'g2', version: '10' });
/** rulesDigest = H("rules-v1", {"id":"r14","version":"1"}) — the bundle g2 worlds are generated under. */
export const RULES_R14_DIGEST: string = H('rules-v1', { id: 'r14', version: '1' });
/**
 * Test-only alias bundle: H("rules-v1", {"id":"r14","version":"2"}) (phase3-rules-m3 §1).
 * Same meaning as r14 version 1; registered only by tests and reference tooling.
 */
export const RULES_R14V2_DIGEST: string = H('rules-v1', { id: 'r14', version: '2' });

/** The generators this build implements, each with the rule bundle its worlds are generated under. */
export const GENERATORS: readonly { readonly name: 'g1' | 'g2'; readonly digest: string; readonly initialRules: string }[] = [
  { name: 'g1', digest: GEN_G1_DIGEST, initialRules: RULES_R2_DIGEST },
  { name: 'g2', digest: GEN_G2_DIGEST, initialRules: RULES_R14_DIGEST },
];

/** The implemented generator a digest names, or undefined. */
export function generatorOf(genDigest: unknown): (typeof GENERATORS)[number] | undefined {
  return GENERATORS.find((g) => g.digest === genDigest);
}
