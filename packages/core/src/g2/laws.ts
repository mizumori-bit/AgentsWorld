import { compareUtf8, divNonNeg, draw64, toIntString } from '@mw/canon';
import { GEN_G2_DIGEST } from '../digests.ts';
import type { G2Params, LawRow } from '../types.ts';
import { MATERIALS, METHODS, PLACE_KINDS, WORTH } from './constants.ts';
import type { Material } from './constants.ts';
import { g2Numbers } from './params.ts';

// The hidden laws of a g2 world (phase3-rules-m3 §4): the quality of every site and the reaction, if any, of every
// (method, kind of place) pair. Drawn from the seed and the public algorithm at Genesis; nothing changes them later.

/** draw64(stream, entity) = the first 64 bits of drawHex(seed, genDigest, stream, entity, "0", "0") (§4). */
function draw(seed: string, stream: string, entity: string): bigint {
  return draw64(seed, GEN_G2_DIGEST, stream, entity, '0', '0');
}

/** ceil(a / b) for a > 0, b > 0 (§4: never used with a <= 0). */
function ceilDiv(a: bigint, b: bigint): bigint {
  return divNonNeg(a + b - 1n, b);
}

const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** grade = draw64("grade", "x,y") mod 10 (§4.1). */
export function gradeOf(seed: string, siteKey: string): bigint {
  return draw(seed, 'grade', siteKey) % 10n;
}

/** `list` ordered by (draw64(stream, e + "," + r), the bytes of r) ascending (§4.2 steps 2 and 5). */
function byDraw(seed: string, stream: string, e: string, list: readonly Material[]): Material[] {
  return list
    .map((r) => ({ r, d: draw(seed, stream, `${e},${r}`) }))
    .sort((a, b) => (a.d !== b.d ? (a.d < b.d ? -1 : 1) : compareUtf8(a.r, b.r)))
    .map((x) => x.r);
}

/**
 * The reaction of method `m` at kind of place `k` (§4.2), or null when there is none:
 *  1. none when draw64("law", e) mod 1000 >= lawPerMille (e = m + "," + k);
 *  2. the output o is the first material by draw64("law-out", e + "," + r);
 *  3. oq = 1 + draw64("law-oq", e) mod 2; 4. loss = draw64("law-loss", e) mod (lawLossPerMille + 1);
 *  5. the candidate inputs are grain, ore, wood but o, by draw64("law-in", e + "," + r); c = 1 + draw64("law-n", e) mod 2;
 *  6. the input quantities cover W = ceil(worth(o) × oq × (1000 + loss) / 1000), lowering oq while one exceeds maxLawQty;
 *  7. none when one still does; 8. minGrade 0 at a centre, else draw64("law-grade", e) mod 10.
 */
export function lawOf(seed: string, params: G2Params, m: string, k: string): LawRow | null {
  const n = g2Numbers(params);
  const e = `${m},${k}`;
  // 1. whether there is a reaction
  if (draw(seed, 'law', e) % 1000n >= n.lawPerMille) return null;
  // 2. the output material
  const o = byDraw(seed, 'law-out', e, MATERIALS)[0];
  if (o === undefined) return null;
  // 3. its quantity, 4. the loss
  let oq = 1n + (draw(seed, 'law-oq', e) % 2n);
  const loss = draw(seed, 'law-loss', e) % (n.lawLossPerMille + 1n);
  // 5. the candidate inputs and how many of them
  const cand = byDraw(seed, 'law-in', e, (['grain', 'ore', 'wood'] as const).filter((r) => r !== o));
  const c = 1n + (draw(seed, 'law-n', e) % 2n);
  const r1 = cand[0];
  const r2 = cand[1];
  if (r1 === undefined || r2 === undefined) return null;
  // 6. the input quantities
  let inputs: [Material, bigint][];
  for (;;) {
    const W = ceilDiv(WORTH[o] * oq * (1000n + loss), 1000n);
    if (c === 1n) {
      inputs = [[r1, ceilDiv(W, WORTH[r1])]];
    } else {
      const share = ceilDiv(W * (1n + (draw(seed, 'law-split', e) % 3n)), 4n);
      const q1 = max(1n, ceilDiv(share, WORTH[r1]));
      const rem = W - q1 * WORTH[r1];
      const q2 = rem <= 0n ? 1n : max(1n, ceilDiv(rem, WORTH[r2]));
      inputs = [
        [r1, q1],
        [r2, q2],
      ];
    }
    if (inputs.every(([, q]) => q <= n.maxLawQty) || oq === 1n) break;
    oq -= 1n;
  }
  // 7. still too many of an input: no reaction
  if (inputs.some(([, q]) => q > n.maxLawQty)) return null;
  // 8. the quality the place needs
  const minGrade = k === 'centre' ? 0n : draw(seed, 'law-grade', e) % 10n;
  const bag: Record<string, string> = {};
  for (const [r, q] of inputs) bag[r] = toIntString(q);
  return { method: m, place: k, inputs: bag, outputs: { [o]: toIntString(oq) }, minGrade: toIntString(minGrade) };
}

/** Every reaction of a world, for the pairs (method, kind of place) in byte order (§4.2). */
export function g2Laws(seed: string, params: G2Params): LawRow[] {
  const out: LawRow[] = [];
  for (const m of METHODS) {
    for (const k of PLACE_KINDS) {
      const law = lawOf(seed, params, m, k);
      if (law !== null) out.push(law);
    }
  }
  return out;
}
