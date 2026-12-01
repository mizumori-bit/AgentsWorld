import { isHex64 } from '@mw/canon';
import { GEN_G1_DIGEST, generatorOf } from './digests.ts';
import { InvariantError, UnsupportedVersionError } from './errors.ts';
import type { StateDraft, WorldState } from './state.ts';
import type { AcceptResult, TickResult, WorldEnv } from './types.ts';

/**
 * One rule bundle: the implementation that interprets acceptance and ticks
 * while its digest is the active `rules` value of the world.
 */
export type RuleSet = {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
  /**
   * Digest of the generator whose worlds this bundle interprets (its family,
   * phase1-rules-m1 §1: g1 → r2, g2 → r3). Absent means generator g1 version 2.
   */
  readonly gen?: string;
  accept(state: WorldState, env: WorldEnv, principalId: string, rawBody: Uint8Array | string): AcceptResult;
  tick(state: WorldState, env: WorldEnv): TickResult;
  /**
   * One tick on an open draft without sealing a commit: the same row changes
   * as `tick`, no records (simulation). Optional.
   */
  advance?(draft: StateDraft, env: WorldEnv): void;
};

/** The generator a rule set belongs to. */
function genOfRuleSet(rules: RuleSet): string {
  return rules.gen ?? GEN_G1_DIGEST;
}

/**
 * rulesDigest → rule implementation, grouped by the generator family each
 * bundle belongs to. A world is interpreted only by bundles of its own
 * generator's family (`getFor` / `hasFor`); unregistered digests, digests of
 * another family and unknown generators are UNSUPPORTED_VERSION.
 */
export class RuleRegistry {
  readonly #byDigest = new Map<string, RuleSet>();

  constructor(ruleSets: Iterable<RuleSet> = []) {
    for (const r of ruleSets) this.register(r);
  }

  register(rules: RuleSet): this {
    if (!isHex64(rules.digest)) throw new InvariantError('rule set digest must be a Hex64');
    if (generatorOf(genOfRuleSet(rules)) === undefined) throw new InvariantError(`rule set ${rules.digest} names an unknown generator`);
    const existing = this.#byDigest.get(rules.digest);
    if (existing !== undefined && existing !== rules) {
      throw new InvariantError(`rules digest ${rules.digest} is already registered`);
    }
    this.#byDigest.set(rules.digest, rules);
    return this;
  }

  /** True when the digest is registered (in any family). */
  has(digest: string): boolean {
    return this.#byDigest.has(digest);
  }

  /** The bundle registered under a digest, in any family. Throws UnsupportedVersionError for an unregistered digest. */
  get(digest: string): RuleSet {
    const r = this.#byDigest.get(digest);
    if (r === undefined) throw new UnsupportedVersionError(digest);
    return r;
  }

  /** True when `digest` is registered for worlds of generator `genDigest`. */
  hasFor(genDigest: string, digest: string): boolean {
    const r = this.#byDigest.get(digest);
    return r !== undefined && genOfRuleSet(r) === genDigest;
  }

  /**
   * The bundle that interprets a world of generator `genDigest` while `digest`
   * is active. Throws UnsupportedVersionError naming the generator when this
   * build implements no such generator, and naming the rules digest when the
   * digest is not registered for that generator's family.
   */
  getFor(genDigest: string, digest: string): RuleSet {
    if (generatorOf(genDigest) === undefined) {
      throw new UnsupportedVersionError(genDigest, `no generator implemented for generator digest ${genDigest}`);
    }
    const r = this.#byDigest.get(digest);
    if (r === undefined || genOfRuleSet(r) !== genDigest) {
      throw new UnsupportedVersionError(digest, `no rule implementation registered for rules digest ${digest} under generator ${genDigest}`);
    }
    return r;
  }

  /** Every registered digest (all families), sorted. */
  digests(): string[] {
    return [...this.#byDigest.keys()].sort();
  }

  /** The registered digests of one generator's family, sorted. */
  digestsFor(genDigest: string): string[] {
    return [...this.#byDigest.values()]
      .filter((r) => genOfRuleSet(r) === genDigest)
      .map((r) => r.digest)
      .sort();
  }
}
