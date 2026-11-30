import type { CValue } from '@mw/canon';
import type {
  DecisionAdoptionV1,
  DecisionRequestV1,
  DecisionResultType,
  DecisionResultV1,
  DecisionStatus,
  DecisionUse,
} from '@mw/core';

export type { DecisionResultType, DecisionStatus, DecisionUse };

/** A question put to a decision provider (wire shape of profile §11.2 `request`). */
export type DecisionRequest = DecisionRequestV1;
/** A provider's answer, correlated with its request (wire shape of profile §11.2 `result`). */
export type DecisionResult = DecisionResultV1;
/** `decision-adoption-v1`: what the WDE port `adoptDecision` receives. */
export type DecisionAdoption = DecisionAdoptionV1;

/** Matches every role / language in a ProviderDescriptor. */
export const ANY = '*';

/** What a provider declares about itself. The router selects on this alone. */
export type ProviderDescriptor = {
  readonly providerId: string;
  readonly version: string;
  /** Digest identifying the provider's implementation and configuration. */
  readonly digest: string;
  readonly uses: readonly DecisionUse[];
  /** Language tags the provider handles; `"*"` for language-independent providers. */
  readonly languages: readonly string[];
  readonly resultTypes: readonly DecisionResultType[];
  /** Roles the provider may decide for; `"*"` for any role. */
  readonly roles: readonly string[];
  /** Whether the provider is currently in service. An unavailable provider is never selected. */
  readonly available: boolean;
  /** IntString; a lower number is preferred when the policy gives no explicit order. */
  readonly priority: string;
};

/** What a provider returns; the router adds correlation and attribution. */
export type ProviderAnswer = {
  readonly status: DecisionStatus;
  /** Typed by the request's `allowedResultType` when resolved, otherwise null. */
  readonly value: CValue;
  readonly evidenceRefs: readonly string[];
};

/** A decision provider. `decide` is synchronous; Phase 0 has no model SDK and no network. */
export interface Provider {
  readonly descriptor: ProviderDescriptor;
  decide(request: DecisionRequest): ProviderAnswer;
}

/**
 * Versioned routing configuration. `policyVersion` is stamped into every
 * result, so a recorded decision names the policy that routed it.
 */
export type RoutingPolicy = {
  readonly policyVersion: string;
  /** Required language tag; omit or null when the request is language-independent. */
  readonly language?: string | null;
  /**
   * Explicit routes per use: an ordered allow-list of providerIds. When a use
   * is listed, only these providers are candidates, in this order. When it is
   * not listed, every eligible provider is a candidate, ordered by descriptor
   * priority.
   */
  readonly routes?: { readonly [U in DecisionUse]?: readonly string[] };
  /** providerIds that must never be selected. */
  readonly exclude?: readonly string[];
};

/** Outcome of routing: exactly one provider, or none. Never several. */
export type Route =
  | { readonly selected: ProviderDescriptor; readonly policyVersion: string }
  | { readonly selected: null; readonly status: 'unsupported'; readonly policyVersion: string };
