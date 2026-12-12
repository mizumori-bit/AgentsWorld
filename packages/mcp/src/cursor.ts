// Opaque experience cursors (phase2-gateway §3): the position (world, principal, and the last seq
// delivered of each of its bodies) sealed
// with the gateway's secret key. Nobody can read one, forge one, or use one for another principal
// or another world; every such use gets the same NOT_AVAILABLE.
//
// Sealing is authenticated encryption, AES-256-GCM, with a synthetic nonce (SIV style): the nonce is
// an HMAC of the plaintext under a separate key. Equal positions therefore give equal cursors (the
// answer to a principal is a function of what it may know — AC-14 at the gateway), and a nonce is
// never reused for a different plaintext. The two keys are derived from the 32-byte master key.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { canonicalize, isId, isIntString, parseStrict } from '@mw/canon';

export type CursorPosition = {
  readonly worldId: string;
  readonly principalId: string;
  /** Per body (oldest first): the last seq already delivered; the next poll starts after it. */
  readonly positions: readonly (readonly [actorId: string, seq: bigint])[];
};

const PREFIX = 'mwc1.';
const AAD = Buffer.from('mw-cursor-v1', 'utf8');
const NONCE = 12;
const TAG = 16;
/** Longest cursor we decode (ids are short and a Muse has few bodies; anything longer is not ours). */
const MAX_CURSOR = 8192;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class CursorCodec {
  readonly #encKey: Buffer;
  readonly #nonceKey: Buffer;

  constructor(masterKey: Uint8Array) {
    if (masterKey.length !== 32) throw new RangeError('the cursor key must be 32 bytes');
    this.#encKey = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'mw-cursor-enc-v1', 32));
    this.#nonceKey = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'mw-cursor-nonce-v1', 32));
  }

  seal(position: CursorPosition): string {
    const plain = Buffer.from(
      canonicalize({ b: position.positions.map(([a, s]) => [a, s.toString()]), p: position.principalId, v: '1', w: position.worldId }),
      'utf8',
    );
    const nonce = createHmac('sha256', this.#nonceKey).update(plain).digest().subarray(0, NONCE);
    const cipher = createCipheriv('aes-256-gcm', this.#encKey, nonce);
    cipher.setAAD(AAD);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return PREFIX + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url');
  }

  /** The position sealed in `cursor`, or null for anything that is not an intact cursor of this gateway. */
  open(cursor: unknown): CursorPosition | null {
    if (typeof cursor !== 'string' || cursor.length > MAX_CURSOR || !cursor.startsWith(PREFIX)) return null;
    const b64 = cursor.slice(PREFIX.length);
    if (!/^[A-Za-z0-9_-]+$/.test(b64)) return null;
    const raw = Buffer.from(b64, 'base64url');
    if (raw.toString('base64url') !== b64 || raw.length <= NONCE + TAG) return null;
    const nonce = raw.subarray(0, NONCE);
    const body = raw.subarray(NONCE, raw.length - TAG);
    const tag = raw.subarray(raw.length - TAG);
    let plain: Buffer;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#encKey, nonce);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      return null;
    }
    // the nonce is a function of the plaintext: a valid tag with another nonce cannot come from us
    const expected = createHmac('sha256', this.#nonceKey).update(plain).digest().subarray(0, NONCE);
    if (!timingSafeEqual(expected, nonce)) return null;
    let value: unknown;
    try {
      value = parseStrict(plain);
    } catch {
      return null;
    }
    if (!isRecord(value) || value['v'] !== '1') return null;
    const { w, p, b } = value;
    if (typeof w !== 'string' || !isId(p) || !Array.isArray(b)) return null;
    const positions: [string, bigint][] = [];
    for (const entry of b as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2 || !isId(entry[0]) || !isIntString(entry[1])) return null;
      positions.push([entry[0], BigInt(entry[1])]);
    }
    return { worldId: w, principalId: p, positions };
  }
}
