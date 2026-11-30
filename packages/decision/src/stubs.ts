import { H, canonicalize } from '@mw/canon';
import type { CValue } from '@mw/canon';
import { DECISION_RESULT_TYPES, DECISION_USES } from '@mw/core';
import { ANY } from './types.ts';
import type {
  DecisionRequest,
  DecisionResultType,
  DecisionUse,
  Provider,
  ProviderAnswer,
  ProviderDescriptor,
} from './types.ts';

/**
 * One row of a decision table. A row matches a request when every field given
 * in `when` equals the request's (input compared as C1 values). The first
 * matching row decides.
 */
export type DecisionRule = {
  readonly when?: {
    readonly use?: DecisionUse;
    readonly role?: string;
    readonly subject?: string;
    readonly input?: CValue;
  };
  readonly value: CValue;
  readonly evidenceRefs?: readonly string[];
};

export type StubOptions = {
  readonly providerId?: string;
  readonly version?: string;
  readonly uses?: readonly DecisionUse[];
  readonly roles?: readonly string[];
  readonly languages?: readonly string[];
  readonly resultTypes?: readonly DecisionResultType[];
  readonly priority?: string;
  readonly available?: boolean;
};

function descriptorOf(kind: string, defaults: { providerId: string; priority: string }, options: StubOptions, config: CValue): ProviderDescriptor {
  const providerId = options.providerId ?? defaults.providerId;
  const version = options.version ?? '1';
  return {
    providerId,
    version,
    digest: H('provider-v1', { kind, providerId, version, config }),
    uses: options.uses ?? DECISION_USES,
    languages: options.languages ?? [ANY],
    resultTypes: options.resultTypes ?? DECISION_RESULT_TYPES,
    roles: options.roles ?? [ANY],
    available: options.available ?? true,
    priority: options.priority ?? defaults.priority,
  };
}

function tableProvider(kind: string, defaults: { providerId: string; priority: string }, table: readonly DecisionRule[], options: StubOptions): Provider {
  const rows = table.map((rule) => ({
    use: rule.when?.use ?? null,
    role: rule.when?.role ?? null,
    subject: rule.when?.subject ?? null,
    input: rule.when?.input === undefined ? null : canonicalize(rule.when.input),
    value: rule.value,
    evidenceRefs: rule.evidenceRefs ?? [],
  }));
  const config: CValue = rows.map((r) => ({ ...r, evidenceRefs: [...r.evidenceRefs] }));
  return {
    descriptor: descriptorOf(kind, defaults, options, config),
    decide(request: DecisionRequest): ProviderAnswer {
      const input = canonicalize(request.input);
      for (const r of rows) {
        if (r.use !== null && r.use !== request.use) continue;
        if (r.role !== null && r.role !== request.role) continue;
        if (r.subject !== null && r.subject !== request.subject) continue;
        if (r.input !== null && r.input !== input) continue;
        return { status: 'resolved', value: r.value, evidenceRefs: r.evidenceRefs };
      }
      return { status: 'abstained', value: null, evidenceRefs: [] };
    },
  };
}

/**
 * Rule stub: a provider that answers from a fixed decision table. No matching
 * row → `abstained`. Default providerId `stub/rule`, priority 10.
 */
export function ruleStub(table: readonly DecisionRule[], options: StubOptions = {}): Provider {
  return tableProvider('rule-table', { providerId: 'stub/rule', priority: '10' }, table, options);
}

/**
 * Swap stub: the same contract under a different providerId (`stub/swap`,
 * priority 20), to show that the router's choice can be exchanged by
 * configuration without touching the world.
 */
export function swapStub(table: readonly DecisionRule[], options: StubOptions = {}): Provider {
  return tableProvider('swap-table', { providerId: 'stub/swap', priority: '20' }, table, options);
}

/**
 * Unavailable stub: a provider that is registered and selectable but never
 * answers — every request yields `unavailable`. Default providerId `stub/down`, priority 30.
 */
export function unavailableStub(options: StubOptions = {}): Provider {
  return {
    descriptor: descriptorOf('unavailable', { providerId: 'stub/down', priority: '30' }, options, null),
    decide(): ProviderAnswer {
      return { status: 'unavailable', value: null, evidenceRefs: [] };
    },
  };
}
