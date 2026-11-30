import { CanonError, canonicalize, compareUtf8, isHex64, isId, isIntString } from '@mw/canon';
import {
  DECISION_RESULT_TYPES,
  DECISION_ROUTER_PRINCIPAL,
  DECISION_STATUSES,
  DECISION_USES,
  decisionInputDigest,
  isDecisionValue,
} from '@mw/core';
import type { CValue } from '@mw/canon';
import { ANY } from './types.ts';
import type {
  DecisionAdoption,
  DecisionRequest,
  DecisionResult,
  DecisionResultType,
  DecisionUse,
  Provider,
  ProviderAnswer,
  ProviderDescriptor,
  Route,
  RoutingPolicy,
} from './types.ts';

/** A descriptor or request field is malformed (a configuration error, not a routing outcome). */
export class DecisionConfigError extends Error {
  readonly code = 'INVALID_DECISION_CONFIG';

  constructor(message: string) {
    super(message);
    this.name = 'DecisionConfigError';
  }
}

function checkDescriptor(d: ProviderDescriptor): void {
  const bad = (msg: string): never => {
    throw new DecisionConfigError(`provider descriptor: ${msg}`);
  };
  if (!isId(d.providerId)) bad('providerId must be an Id');
  if (!isId(d.version)) bad('version must be an Id');
  if (!isHex64(d.digest)) bad('digest must be a Hex64');
  if (!isIntString(d.priority)) bad('priority must be an IntString');
  if (typeof d.available !== 'boolean') bad('available must be a boolean');
  if (!everyOf(d.uses, (u) => (DECISION_USES as readonly string[]).includes(u))) bad('uses has an unknown use');
  if (!everyOf(d.resultTypes, (t) => (DECISION_RESULT_TYPES as readonly string[]).includes(t))) {
    bad('resultTypes has an unknown result type');
  }
  if (!everyOf(d.roles, (r) => r === ANY || isId(r))) bad('roles must be Ids or "*"');
  if (!everyOf(d.languages, (l) => l === ANY || isId(l))) bad('languages must be Ids or "*"');
}

function everyOf(list: readonly string[], accepts: (item: string) => boolean): boolean {
  const items: unknown = list;
  return Array.isArray(items) && (items as readonly unknown[]).every((item) => typeof item === 'string' && accepts(item));
}

/** The set of providers the router may choose from. At most one provider per providerId. */
export class ProviderRegistry {
  readonly #providers = new Map<string, Provider>();

  constructor(providers: Iterable<Provider> = []) {
    for (const p of providers) this.register(p);
  }

  register(provider: Provider): this {
    checkDescriptor(provider.descriptor);
    if (this.#providers.has(provider.descriptor.providerId)) {
      throw new DecisionConfigError(`provider ${provider.descriptor.providerId} is already registered`);
    }
    this.#providers.set(provider.descriptor.providerId, provider);
    return this;
  }

  /** Remove a provider; removing an unknown id is a no-op. */
  unregister(providerId: string): this {
    this.#providers.delete(providerId);
    return this;
  }

  get(providerId: string): Provider | undefined {
    return this.#providers.get(providerId);
  }

  /** Descriptors in providerId byte order. */
  descriptors(): ProviderDescriptor[] {
    return [...this.#providers.values()]
      .map((p) => p.descriptor)
      .sort((a, b) => compareUtf8(a.providerId, b.providerId));
  }

  get size(): number {
    return this.#providers.size;
  }
}

function eligible(d: ProviderDescriptor, request: DecisionRequest, policy: RoutingPolicy): boolean {
  if (!d.available) return false;
  if (policy.exclude?.includes(d.providerId) === true) return false;
  if (!d.uses.includes(request.use)) return false;
  if (!d.resultTypes.includes(request.allowedResultType)) return false;
  if (!d.roles.includes(ANY) && !d.roles.includes(request.role)) return false;
  const language = policy.language ?? null;
  if (language !== null && !d.languages.includes(ANY) && !d.languages.includes(language)) return false;
  return true;
}

/**
 * Select exactly one provider for a request — or none. Pure: looks only at
 * descriptors and the policy, calls nothing, and gives the same answer for the
 * same inputs.
 *
 * A provider is eligible when it is available, not excluded, and covers the
 * request's use, role, allowed result type and (if the policy names one) the
 * language. Among eligible providers the order is:
 *  - the policy's explicit route for the use, if there is one (an ordered
 *    allow-list of providerIds);
 *  - otherwise ascending descriptor priority, ties broken by providerId byte order.
 * The first one is selected. There is no fan-out and no fallback after selection.
 */
export function route(request: DecisionRequest, registry: ProviderRegistry, policy: RoutingPolicy): Route {
  if (!isId(policy.policyVersion)) throw new DecisionConfigError('policyVersion must be an Id');
  const candidates = registry.descriptors().filter((d) => eligible(d, request, policy));
  const explicit = policy.routes?.[request.use];
  let selected: ProviderDescriptor | undefined;
  if (explicit !== undefined) {
    for (const providerId of explicit) {
      selected = candidates.find((d) => d.providerId === providerId);
      if (selected !== undefined) break;
    }
  } else {
    selected = [...candidates].sort((a, b) => {
      const pa = BigInt(a.priority);
      const pb = BigInt(b.priority);
      if (pa !== pb) return pa < pb ? -1 : 1;
      return compareUtf8(a.providerId, b.providerId);
    })[0];
  }
  return selected === undefined
    ? { selected: null, status: 'unsupported', policyVersion: policy.policyVersion }
    : { selected, policyVersion: policy.policyVersion };
}

/** Build a request; `inputDigest` is computed as H("decision-input-v1", input). */
export function buildRequest(fields: {
  readonly worldId: string;
  readonly requestId: string;
  readonly use: DecisionUse;
  readonly role: string;
  readonly subject: string;
  readonly observedTick: string;
  readonly input: CValue;
  readonly allowedResultType: DecisionResultType;
  readonly deadlineTick: string;
}): DecisionRequest {
  for (const f of ['worldId', 'requestId', 'role', 'subject'] as const) {
    if (!isId(fields[f])) throw new DecisionConfigError(`request.${f} must be an Id`);
  }
  if (!(DECISION_USES as readonly string[]).includes(fields.use)) throw new DecisionConfigError('request.use is unknown');
  if (!(DECISION_RESULT_TYPES as readonly string[]).includes(fields.allowedResultType)) {
    throw new DecisionConfigError('request.allowedResultType is unknown');
  }
  if (!isIntString(fields.observedTick) || !isIntString(fields.deadlineTick)) {
    throw new DecisionConfigError('request ticks must be IntStrings');
  }
  let inputDigest: string;
  try {
    inputDigest = decisionInputDigest(fields.input);
  } catch (e) {
    if (e instanceof CanonError) throw new DecisionConfigError(`request.input is not a C1 value (${e.message})`);
    throw e;
  }
  return {
    schemaVersion: '1',
    worldId: fields.worldId,
    requestId: fields.requestId,
    use: fields.use,
    role: fields.role,
    subject: fields.subject,
    observedTick: fields.observedTick,
    input: fields.input,
    inputDigest,
    allowedResultType: fields.allowedResultType,
    deadlineTick: fields.deadlineTick,
  };
}

function resultOf(
  request: DecisionRequest,
  provider: { readonly providerId: string; readonly version: string },
  policyVersion: string,
  answer: ProviderAnswer,
): DecisionResult {
  return {
    worldId: request.worldId,
    requestId: request.requestId,
    inputDigest: request.inputDigest,
    providerId: provider.providerId,
    providerVersion: provider.version,
    policyVersion,
    status: answer.status,
    resultType: request.allowedResultType,
    value: answer.value,
    evidenceRefs: answer.evidenceRefs,
  };
}

const NO_ANSWER = { value: null, evidenceRefs: [] } as const;

/** A provider answer that does not honour the contract is treated as "provider unavailable". */
function checkedAnswer(request: DecisionRequest, answer: unknown): ProviderAnswer {
  const unavailable: ProviderAnswer = { status: 'unavailable', ...NO_ANSWER };
  if (typeof answer !== 'object' || answer === null) return unavailable;
  const a = answer as { readonly status?: unknown; readonly value?: unknown; readonly evidenceRefs?: unknown };
  const status = DECISION_STATUSES.find((s) => s === a.status);
  if (status === undefined) return unavailable;
  const refs = a.evidenceRefs;
  if (!Array.isArray(refs) || !refs.every((r) => isId(r))) return unavailable;
  const evidenceRefs = refs as readonly string[];
  if (status !== 'resolved') return { status, value: null, evidenceRefs };
  const value = a.value as CValue;
  try {
    canonicalize(value);
  } catch {
    return unavailable;
  }
  return isDecisionValue(request.allowedResultType, value) ? { status, value, evidenceRefs } : unavailable;
}

/**
 * Route a request and ask the one selected provider. Exactly one provider is
 * called, or none when no provider is eligible (status `unsupported`,
 * attributed to the router). A provider that throws or returns something
 * outside the contract yields `unavailable`; no other provider is tried.
 */
export function decide(request: DecisionRequest, registry: ProviderRegistry, policy: RoutingPolicy): DecisionResult {
  const chosen = route(request, registry, policy);
  if (chosen.selected === null) {
    return resultOf(request, { providerId: DECISION_ROUTER_PRINCIPAL, version: '0' }, chosen.policyVersion, {
      status: 'unsupported',
      ...NO_ANSWER,
    });
  }
  const provider = registry.get(chosen.selected.providerId);
  let answer: ProviderAnswer;
  try {
    answer = checkedAnswer(request, provider?.decide(request));
  } catch {
    answer = { status: 'unavailable', ...NO_ANSWER };
  }
  return resultOf(request, chosen.selected, chosen.policyVersion, answer);
}

/** The `decision-adoption-v1` envelope for a request and its result. */
export function buildAdoption(request: DecisionRequest, result: DecisionResult): DecisionAdoption {
  return { schema: 'decision-adoption-v1', request, result };
}

/** C1 text of the adoption envelope: the body to hand to `adoptDecision`. */
export function adoptionBody(request: DecisionRequest, result: DecisionResult): string {
  return canonicalize(buildAdoption(request, result));
}
