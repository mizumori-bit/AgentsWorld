import { H } from './canonicalize.ts';
import { assertHex64, parseIntString } from './ints.ts';

/**
 * R1 local draw (profile §2):
 *   drawHex = H("draw-v1", seedHex, ruleDigest, stream, entity, tick, drawIndex)
 * `tick` and `drawIndex` are IntStrings. There is no order-dependent global PRNG.
 */
export function drawHex(
  seedHex: string,
  ruleDigest: string,
  stream: string,
  entity: string,
  tick: string,
  drawIndex: string,
): string {
  assertHex64(seedHex);
  assertHex64(ruleDigest);
  parseIntString(tick);
  parseIntString(drawIndex);
  return H('draw-v1', seedHex, ruleDigest, stream, entity, tick, drawIndex);
}

/** First 16 hex characters of drawHex read as an unsigned big-endian 64-bit integer. */
export function draw64(
  seedHex: string,
  ruleDigest: string,
  stream: string,
  entity: string,
  tick: string,
  drawIndex: string,
): bigint {
  return BigInt(`0x${drawHex(seedHex, ruleDigest, stream, entity, tick, drawIndex).slice(0, 16)}`);
}

/** Least significant bit of draw64 (0n or 1n). */
export function bit(
  seedHex: string,
  ruleDigest: string,
  stream: string,
  entity: string,
  tick: string,
  drawIndex: string,
): bigint {
  return draw64(seedHex, ruleDigest, stream, entity, tick, drawIndex) & 1n;
}
