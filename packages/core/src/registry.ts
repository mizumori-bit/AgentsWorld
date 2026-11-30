import { isHex64 } from '@mw/canon';
import { InvariantError, UnsupportedVersionError } from './errors.ts';
import type { WorldState } from './state.ts';
import type { AcceptResult, Env, TickResult } from './types.ts';

/**
 * One rule bundle: the implementation that interprets acceptance and ticks
 * while its digest is the active `rules` value of the world.
 */
export type RuleSet = {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
  accept(state: WorldState, env: Env, principalId: string, rawBody: Uint8Array | string): AcceptResult;
  tick(state: WorldState, env: Env): TickResult;
};

/** rulesDigest → rule implementation. Unregistered digests are UNSUPPORTED_VERSION. */
export class RuleRegistry {
  readonly #byDigest = new Map<string, RuleSet>();

  constructor(ruleSets: Iterable<RuleSet> = []) {
    for (const r of ruleSets) this.register(r);
  }

  register(rules: RuleSet): this {
    if (!isHex64(rules.digest)) throw new InvariantError('rule set digest must be a Hex64');
    const existing = this.#byDigest.get(rules.digest);
    if (existing !== undefined && existing !== rules) {
      throw new InvariantError(`rules digest ${rules.digest} is already registered`);
    }
    this.#byDigest.set(rules.digest, rules);
    return this;
  }

  has(digest: string): boolean {
    return this.#byDigest.has(digest);
  }

  /** Throws UnsupportedVersionError for an unregistered digest. */
  get(digest: string): RuleSet {
    const r = this.#byDigest.get(digest);
    if (r === undefined) throw new UnsupportedVersionError(digest);
    return r;
  }

  digests(): string[] {
    return [...this.#byDigest.keys()].sort();
  }
}
