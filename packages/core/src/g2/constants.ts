// The constants of the laws and inventions (phase3-rules-m3 §3, L1: public). Shared by generator g2 version 10
// (which draws the laws from them) and rule bundle r14 (which checks experiments, definitions and their review).

/** The four materials (coin is not one), in byte order (phase3-rules-m3 §3). */
export const MATERIALS = ['grain', 'ore', 'tools', 'wood'] as const;
export type Material = (typeof MATERIALS)[number];

/** The worth of each material (phase3-rules-m3 §3). CRAFT keeps worth: wood 2 + ore 1 → tools 1 (4 + 3 = 7). */
export const WORTH: Readonly<Record<Material, bigint>> = Object.freeze({ grain: 1n, ore: 3n, tools: 7n, wood: 2n });

/** The four methods, in byte order (phase3-rules-m3 §3). */
export const METHODS = ['grind', 'heat', 'press', 'soak'] as const;
/** The four kinds of place, in byte order (phase3-rules-m3 §3). */
export const PLACE_KINDS = ['centre', 'field', 'mine', 'woodlot'] as const;

/** The most of one material an experiment may put in (phase3-rules-m3 §3). */
export const MAX_EXPERIMENT_QTY = 16n;
/** The most of one material a definition's inputs, outputs or step bags may hold (phase3-rules-m3 §3). */
export const MAX_BAG_QTY = 999n;
/** The most steps of a definition (phase3-rules-m3 §3). */
export const MAX_STEPS = 8n;
/** The most times a `use` step may run its definition (phase3-rules-m3 §3). */
export const MAX_TIMES = 9n;
/** The most method steps of a definition once expanded (phase3-rules-m3 §3). */
export const MAX_FLAT_STEPS = 64n;
/** The most definitions one body knows (phase3-rules-m3 §3). */
export const MAX_KNOWN = 64n;
/** The most finding rows of one body (phase3-rules-m3 §3). */
export const MAX_FINDINGS = 256n;
/** The most proposals of a principal's bodies under review (phase3-rules-m3 §3). */
export const MAX_OPEN_INVENTIONS = 4n;
/** The most bytes (UTF-8) of a definition's name (phase3-rules-m3 §3). */
export const MAX_NAME_BYTES = 64n;

/** True for a material. */
export function isMaterial(v: unknown): v is Material {
  return typeof v === 'string' && (MATERIALS as readonly string[]).includes(v);
}

/** True for a method. */
export function isMethod(v: unknown): v is (typeof METHODS)[number] {
  return typeof v === 'string' && (METHODS as readonly string[]).includes(v);
}

/** True for a kind of place. */
export function isPlaceKind(v: unknown): v is (typeof PLACE_KINDS)[number] {
  return typeof v === 'string' && (PLACE_KINDS as readonly string[]).includes(v);
}

/** worth(B) = Σ worth(r) × B[r] (phase3-rules-m3 §3), for a bag of materials. */
export function worthOf(bag: { readonly [material: string]: string }): bigint {
  let total = 0n;
  for (const [r, q] of Object.entries(bag)) {
    const w = isMaterial(r) ? WORTH[r] : 0n;
    total += w * BigInt(q);
  }
  return total;
}
