// Validation helpers shared by the Parameters schemas of every generator.

export const LIMIT_FIELDS = [
  'maxStages',
  'maxOpsPerStage',
  'maxSpanTicks',
  'maxCommandBytes',
  'rootBudget',
  'tickBudget',
  'maxLiveOrdersPerPrincipal',
  'maxAdmissionsPerPrincipalPerTick',
] as const;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

/**
 * Principal ids starting with "sys/" are reserved for the system's own issuers
 * ("sys/mind", "sys/router"): never a key of `principals` (INVALID_PARAMS) and
 * never accepted from (NOT_AVAILABLE) (profile v2 §6, phase1-rules-m2 §11).
 */
export const SYSTEM_PRINCIPAL_PREFIX = 'sys/';

/** True for a reserved system principal id. */
export function isSystemPrincipal(principalId: string): boolean {
  return principalId.startsWith(SYSTEM_PRINCIPAL_PREFIX);
}
