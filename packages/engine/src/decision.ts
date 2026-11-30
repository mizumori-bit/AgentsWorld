// Glue between the Decision Router and the engine's adoption port (architecture §6).
//
// A decision is asked for OUTSIDE the tick path, by whoever operates the world;
// a resolved answer is handed to WorldEngine.adoptDecision, which records it.
// The tick path never calls a provider and never waits for one.
import type { CValue } from '@mw/canon';
import type { DecisionResultType, DecisionUse } from '@mw/core';
import { adoptionBody, buildRequest, decide } from '@mw/decision';
import type { DecisionRequest, DecisionResult, ProviderRegistry, RoutingPolicy } from '@mw/decision';
import type { WorldEngine } from './engine.ts';
import type { AdoptResponse } from './types.ts';

export type DecisionQuestion = {
  readonly requestId: string;
  readonly use: DecisionUse;
  readonly role: string;
  readonly subject: string;
  readonly input: CValue;
  readonly allowedResultType: DecisionResultType;
  /** Last tick at which the answer may still be adopted (adoption requires tick + 1 <= deadlineTick). */
  readonly deadlineTick: string;
};

export type DecideAndAdoptResult = {
  readonly request: DecisionRequest;
  /** What the one routed provider (or the router itself) answered. */
  readonly result: DecisionResult;
  /** The engine's answer to the adoption, or null when the result was not `resolved` and nothing was submitted. */
  readonly adoption: AdoptResponse | null;
};

/**
 * Route one question to exactly one provider and, if it resolved, record the
 * answer in the world. The request is bound to the engine's world and to the
 * tick observed now. An unresolved answer (abstained, unsupported,
 * unavailable, …) records nothing; the world goes on without it.
 */
export function decideAndAdopt(
  engine: WorldEngine,
  question: DecisionQuestion,
  providers: ProviderRegistry,
  policy: RoutingPolicy,
): DecideAndAdoptResult {
  const request = buildRequest({ ...question, worldId: engine.worldId, observedTick: engine.head().tick });
  const result = decide(request, providers, policy);
  const adoption = result.status === 'resolved' ? engine.adoptDecision(adoptionBody(request, result)) : null;
  return { request, result, adoption };
}
