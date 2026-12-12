// The gateway's own table (phase2-gateway §2): a SQLite file `gateway.db` beside the world's
// `world.db`, never part of the world's history (no Replay, no Verify, no archive).
//
// It holds what the gateway alone knows: which external Muse a registration code or a Bearer token
// belongs to (hashes only), which principal ID it was given, the read position of each principal's
// experience, the per-token rate-limit counters, and the secret key of its cursors. The mapping
// between a Muse and its principal / body never leaves this file (META-INFO-03).
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isId } from '@mw/canon';
import { betterSqlite3Driver, isBusy, isConstraint } from '@mw/store-sqlite';
import type { SqlConnection, SqlDriver, SqlRow, SqlValue } from '@mw/store-sqlite';

export const GATEWAY_DB = 'gateway.db';
export const GATEWAY_SCHEMA = 'mw-gateway-v1';

/** Source of the gateway's random values (tokens, codes, keys, principal IDs). Tests may fix it. */
export type RandomSource = (bytes: number) => Uint8Array;
export const systemRandom: RandomSource = (n) => new Uint8Array(randomBytes(n));

export class GatewayStoreError extends Error {
  readonly code: 'NOT_AVAILABLE' | 'INVALID_DECLARATION' | 'UNAVAILABLE';
  constructor(code: GatewayStoreError['code'], message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'GatewayStoreError';
    this.code = code;
  }
}

/** A Muse as the gateway knows it. `principalId` is null until the operator gives it one (bind or incarnate). */
export type MuseRecord = { readonly museId: string; readonly label: string | null; readonly principalId: string | null };

export type GatewayStoreOptions = {
  readonly driver?: SqlDriver;
  readonly random?: RandomSource;
  /** A fixed cursor key (32 bytes) for a new gateway.db, instead of a random one (tests). */
  readonly cursorKey?: Uint8Array;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value ANY NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS muse (
  muse_id TEXT PRIMARY KEY,
  label TEXT,
  principal_id TEXT UNIQUE,
  created_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS invite (
  code_hash TEXT PRIMARY KEY,
  muse_id TEXT NOT NULL REFERENCES muse(muse_id),
  created_ms INTEGER NOT NULL,
  used_ms INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS token (
  token_hash TEXT PRIMARY KEY,
  muse_id TEXT NOT NULL REFERENCES muse(muse_id),
  created_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS read_pos (
  principal_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (principal_id, actor_id)
) STRICT;
CREATE TABLE IF NOT EXISTS rate (
  token_hash TEXT NOT NULL,
  bucket TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (token_hash, bucket)
) STRICT;
CREATE TABLE IF NOT EXISTS generated (
  principal_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (principal_id, key)
) STRICT;
`;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The hash a secret (token, code) is stored under. Both are high-entropy random strings, so one SHA-256 suffices. */
export function secretHash(secret: string): string {
  return sha256Hex(`mw-gateway-secret-v1\n${secret}`);
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function text(row: SqlRow | undefined, column: string): string | null {
  const v = row?.[column];
  return typeof v === 'string' ? v : null;
}

/** The gateway's table of one world, in `<dir>/gateway.db`. */
export class GatewayStore {
  readonly path: string;
  readonly worldId: string;
  readonly #conn: SqlConnection;
  readonly #driver: SqlDriver;
  readonly #random: RandomSource;
  readonly #cursorKey: Uint8Array;

  private constructor(path: string, worldId: string, conn: SqlConnection, driver: SqlDriver, random: RandomSource, cursorKey: Uint8Array) {
    this.path = path;
    this.worldId = worldId;
    this.#conn = conn;
    this.#driver = driver;
    this.#random = random;
    this.#cursorKey = cursorKey;
  }

  /**
   * Open (creating it if needed) the gateway table of the world `worldId` in `dir`. A gateway.db
   * that belongs to another world is refused (NOT_AVAILABLE): tokens and read positions are per world.
   */
  static open(dir: string, worldId: string, options: GatewayStoreOptions = {}): GatewayStore {
    const driver = options.driver ?? betterSqlite3Driver;
    const random = options.random ?? systemRandom;
    const path = join(dir, GATEWAY_DB);
    const conn = driver.open(path, { readOnly: false, mustExist: false, busyTimeoutMs: 5000 });
    try {
      conn.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
      conn.begin('immediate');
      try {
        conn.exec(SCHEMA_SQL);
        const meta = (name: string): SqlValue | undefined => conn.prepare('SELECT value FROM meta WHERE name = ?').get(name)?.['value'];
        const put = (name: string, value: string | Uint8Array): void => {
          conn.prepare('INSERT INTO meta (name, value) VALUES (?, ?)').run(name, value);
        };
        const schema = meta('schema');
        if (schema === undefined) {
          put('schema', GATEWAY_SCHEMA);
          put('world_id', worldId);
          const key = options.cursorKey ?? random(32);
          if (key.length !== 32) throw new GatewayStoreError('INVALID_DECLARATION', 'the cursor key must be 32 bytes');
          put('cursor_key', key);
        } else if (schema !== GATEWAY_SCHEMA) {
          throw new GatewayStoreError('INVALID_DECLARATION', `${path} is not a ${GATEWAY_SCHEMA} gateway table`);
        }
        if (meta('world_id') !== worldId) throw new GatewayStoreError('NOT_AVAILABLE', `${path} belongs to another world`);
        const key = meta('cursor_key');
        if (!(key instanceof Uint8Array) || key.length !== 32) throw new GatewayStoreError('INVALID_DECLARATION', `${path} has no valid cursor key`);
        conn.commit();
        return new GatewayStore(path, worldId, conn, driver, random, new Uint8Array(key));
      } catch (e) {
        if (conn.inTransaction) conn.rollback();
        throw e;
      }
    } catch (e) {
      conn.close();
      if (e instanceof GatewayStoreError) throw e;
      throw new GatewayStoreError(isBusy(driver, e) ? 'UNAVAILABLE' : 'INVALID_DECLARATION', `cannot open ${path}: ${e instanceof Error ? e.message : String(e)}`, e);
    }
  }

  /** The secret key of this gateway's cursors (32 bytes). */
  get cursorKey(): Uint8Array {
    return this.#cursorKey;
  }

  /** Random bytes from this gateway's source. */
  random(n: number): Uint8Array {
    return this.#random(n);
  }

  #tx<T>(fn: () => T): T {
    this.#conn.begin('immediate');
    try {
      const out = fn();
      this.#conn.commit();
      return out;
    } catch (e) {
      if (this.#conn.inTransaction) this.#conn.rollback();
      throw e;
    }
  }

  /**
   * A new Muse and its one-time registration code (operator: `mw muse invite`). `principalId`
   * binds the Muse to an existing principal at once (the genesis principals of a world, e.g. pA in
   * G2); without it the Muse gets a principal when it is incarnated. The code is returned once and
   * only its hash is kept.
   */
  invite(options: { readonly label?: string; readonly principalId?: string; readonly nowMs: number }): { readonly museId: string; readonly code: string } {
    if (options.principalId !== undefined && (!isId(options.principalId) || options.principalId.startsWith('sys/'))) {
      throw new GatewayStoreError('INVALID_DECLARATION', 'the principal must be an Id outside sys/');
    }
    const code = `mwc_${base64url(this.#random(18))}`;
    return this.#tx(() => {
      const n = (this.#conn.prepare('SELECT COUNT(*) AS n FROM muse').get()?.['n'] as bigint | undefined) ?? 0n;
      const museId = `muse-${(n + 1n).toString()}`;
      try {
        this.#conn.prepare('INSERT INTO muse (muse_id, label, principal_id, created_ms) VALUES (?, ?, ?, ?)').run(museId, options.label ?? null, options.principalId ?? null, BigInt(options.nowMs));
      } catch (e) {
        if (isConstraint(this.#driver, e)) throw new GatewayStoreError('INVALID_DECLARATION', 'that principal already belongs to another Muse');
        throw e;
      }
      this.#conn.prepare('INSERT INTO invite (code_hash, muse_id, created_ms, used_ms) VALUES (?, ?, ?, NULL)').run(secretHash(code), museId, BigInt(options.nowMs));
      return { museId, code };
    });
  }

  /**
   * Exchange a registration code for a Bearer token (`register`). The code is spent in the same
   * transaction; an unknown or already used code gives null (one answer for both). The token is
   * returned once and only its hash is kept.
   */
  register(code: string, nowMs: number): { readonly token: string; readonly museId: string } | null {
    const token = `mwt_${base64url(this.#random(32))}`;
    return this.#tx(() => {
      const row = this.#conn.prepare('SELECT muse_id FROM invite WHERE code_hash = ? AND used_ms IS NULL').get(secretHash(code));
      const museId = text(row, 'muse_id');
      if (museId === null) return null;
      this.#conn.prepare('UPDATE invite SET used_ms = ? WHERE code_hash = ?').run(BigInt(nowMs), secretHash(code));
      this.#conn.prepare('INSERT INTO token (token_hash, muse_id, created_ms) VALUES (?, ?, ?)').run(secretHash(token), museId, BigInt(nowMs));
      return { token, museId };
    });
  }

  /** The Muse a Bearer token belongs to, or null. */
  museOfToken(token: string): MuseRecord | null {
    const row = this.#conn
      .prepare('SELECT m.muse_id AS muse_id, m.label AS label, m.principal_id AS principal_id FROM token t JOIN muse m ON m.muse_id = t.muse_id WHERE t.token_hash = ?')
      .get(secretHash(token));
    const museId = text(row, 'muse_id');
    if (museId === null) return null;
    return { museId, label: text(row, 'label'), principalId: text(row, 'principal_id') };
  }

  muse(museId: string): MuseRecord | null {
    const row = this.#conn.prepare('SELECT muse_id, label, principal_id FROM muse WHERE muse_id = ?').get(museId);
    const id = text(row, 'muse_id');
    if (id === null) return null;
    return { museId: id, label: text(row, 'label'), principalId: text(row, 'principal_id') };
  }

  /**
   * The principal of `museId`, assigning a fresh opaque one first if it has none (`mw muse incarnate`).
   * The ID is random — nothing in it relates to the Muse, its label or the order of registration.
   */
  principalFor(museId: string): string {
    return this.#tx(() => {
      const row = this.#conn.prepare('SELECT principal_id FROM muse WHERE muse_id = ?').get(museId);
      if (row === undefined) throw new GatewayStoreError('NOT_AVAILABLE', `no Muse ${museId}`);
      const existing = text(row, 'principal_id');
      if (existing !== null) return existing;
      const principalId = `pm-${Buffer.from(this.#random(8)).toString('hex')}`;
      this.#conn.prepare('UPDATE muse SET principal_id = ? WHERE muse_id = ?').run(principalId, museId);
      return principalId;
    });
  }

  /** The last experience seq returned to `principalId` for `actorId` (0 when nothing was read yet). */
  readPosition(principalId: string, actorId: string): bigint {
    const v = this.#conn.prepare('SELECT seq FROM read_pos WHERE principal_id = ? AND actor_id = ?').get(principalId, actorId)?.['seq'];
    return typeof v === 'bigint' ? v : 0n;
  }

  /** Every stored read position of `principalId`, by actorId. */
  readPositions(principalId: string): (readonly [string, bigint])[] {
    return this.#conn
      .prepare('SELECT actor_id, seq FROM read_pos WHERE principal_id = ? ORDER BY actor_id')
      .all(principalId)
      .map((row) => [text(row, 'actor_id') ?? '', row['seq'] as bigint] as const);
  }

  /** Record what was returned. Positions only move forward (a stale cursor never rewinds the stored one). */
  advanceReadPosition(principalId: string, actorId: string, seq: bigint): void {
    this.#conn
      .prepare('INSERT INTO read_pos (principal_id, actor_id, seq) VALUES (?, ?, ?) ON CONFLICT (principal_id, actor_id) DO UPDATE SET seq = MAX(seq, excluded.seq)')
      .run(principalId, actorId, seq);
  }

  /**
   * Count one request of `bucket` for a token in the fixed window `window` (e.g. the minute
   * number). Returns the count including this request; when it is over `limit` the request is
   * not counted (a refused request does not use up the next window either).
   */
  takeRate(tokenHash: string, bucket: string, window: bigint, limit: bigint): { readonly allowed: boolean; readonly count: bigint } {
    return this.#tx(() => {
      const row = this.#conn.prepare('SELECT window, count FROM rate WHERE token_hash = ? AND bucket = ?').get(tokenHash, bucket);
      const sameWindow = row !== undefined && row['window'] === window;
      const count = sameWindow ? (row['count'] as bigint) : 0n;
      if (count + 1n > limit) return { allowed: false, count };
      this.#conn
        .prepare('INSERT INTO rate (token_hash, bucket, window, count) VALUES (?, ?, ?, ?) ON CONFLICT (token_hash, bucket) DO UPDATE SET window = excluded.window, count = excluded.count')
        .run(tokenHash, bucket, window, count + 1n);
      return { allowed: true, count: count + 1n };
    });
  }

  /**
   * A command the gateway built for a principal (say, set_routine, set_attention): the same
   * request with the same key gets the same body again, so that a re-send is a DUPLICATE in the
   * world and not a KEY_REUSED. A different request under the key is returned as is (core decides).
   */
  generatedBody(principalId: string, key: string, requestHash: string, build: () => string): string {
    return this.#tx(() => {
      const row = this.#conn.prepare('SELECT request_hash, body FROM generated WHERE principal_id = ? AND key = ?').get(principalId, key);
      if (row !== undefined) {
        if (row['request_hash'] === requestHash) return text(row, 'body') ?? build();
        return build();
      }
      const body = build();
      this.#conn.prepare('INSERT INTO generated (principal_id, key, request_hash, body) VALUES (?, ?, ?, ?)').run(principalId, key, requestHash, body);
      return body;
    });
  }

  close(): void {
    this.#conn.close();
  }
}
