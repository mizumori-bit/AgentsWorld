// World creation and the "writer or port" entry used by one-shot CLI commands.
import { randomUUID } from 'node:crypto';
import { rawByteLength } from '@mw/canon';
import { CANON_VERSION, InvariantError, RNG_VERSION, defaultRegistry, genesis, makeWorldEnv } from '@mw/core';
import type { Head, RuleRegistry } from '@mw/core';
import { ARCHIVE_FORMAT, ENGINE_ABI, MANIFEST_SCHEMA, createWorld, openReader, parseInstant } from '@mw/store-sqlite';
import type { FaultHook, SqlDriver, WorldManifest, WorldSeason } from '@mw/store-sqlite';
import { systemClock } from './clock.ts';
import { WorldEngine } from './engine.ts';
import type { EngineOptions } from './engine.ts';
import { OVERSIZED_COMMAND, deliverSubmit } from './port.ts';
import type { PortCallOptions } from './port.ts';
import { EngineError, NOT_AVAILABLE, WORLD_CLOSED, busy, toEngineError } from './types.ts';
import type { AcceptRequest, AcceptResponse, StepResponse } from './types.ts';

export type InitWorldOptions = {
  readonly seed: string;
  /** A `g1-params-v2` or current `g2-params-*` value (validated; nothing is defaulted). */
  readonly params: unknown;
  /** Default: a random UUID. */
  readonly worldId?: string;
  /** Default: a random UUID. */
  readonly lineageId?: string;
  readonly generation?: string;
  readonly kind?: string;
  readonly parent?: WorldManifest['parent'];
  readonly season?: Partial<Omit<WorldSeason, 'basis'>>;
  readonly registry?: RuleRegistry;
  readonly driver?: SqlDriver;
  readonly fault?: FaultHook | null;
};

/**
 * Generate a world with @mw/core and create its database in `dir`.
 * Refuses a directory that already holds a world.
 * Throws EngineError (INVALID_DECLARATION for bad params, an existing world or a
 * target that cannot hold one; BUSY while another writer holds the lock).
 */
export function initWorld(dir: string, options: InitWorldOptions): { manifest: WorldManifest; head: Head } {
  try {
    const env = makeWorldEnv(options.seed, options.params, options.registry ?? defaultRegistry());
    const g = genesis(env);
    // generator and initial rule bundle as the generated world names them (g1 / r2, g2 / its current bundle)
    const rulesRow = g.state.get('rules', 'rules');
    if (rulesRow === undefined) throw new InvariantError('genesis produced no rules row');
    const manifest: WorldManifest = {
      schema: MANIFEST_SCHEMA,
      worldId: options.worldId ?? randomUUID(),
      lineageId: options.lineageId ?? randomUUID(),
      generation: options.generation ?? '1',
      kind: options.kind ?? 'development',
      parent: options.parent ?? null,
      season: { basis: 'utc', startsAt: options.season?.startsAt ?? null, endsAt: options.season?.endsAt ?? null },
      seed: env.seed,
      params: env.params,
      gen: rulesRow.gen,
      rules: rulesRow.rules,
      canon: CANON_VERSION,
      rng: RNG_VERSION,
      engineAbi: ENGINE_ABI,
      archiveFormat: ARCHIVE_FORMAT,
      genesisHash: g.commit.hash,
    };
    createWorld(dir, manifest, g.commit, g.state, {
      ...(options.driver === undefined ? {} : { driver: options.driver }),
      ...(options.fault === undefined ? {} : { fault: options.fault }),
    });
    return { manifest, head: g.state.head() };
  } catch (e) {
    throw toEngineError(e);
  }
}

export type WriterOrPort<T> = {
  /** This process got the writer lock: use the engine. It is closed when the callback settles. */
  readonly writer: (engine: WorldEngine) => T | Promise<T>;
  /** Another process holds the writer lock: talk to its request port. */
  readonly port: (dir: string) => T | Promise<T>;
};

/**
 * Try to become the writer of `dir`; when another process holds the writer
 * lock (BUSY, reason WRITER_LOCKED), fall back to that process's request port.
 * Any other failure to open the world is thrown as EngineError.
 */
export async function withWriterOrPort<T>(dir: string, options: EngineOptions, use: WriterOrPort<T>): Promise<T> {
  let engine: WorldEngine;
  try {
    engine = WorldEngine.open(dir, options);
  } catch (e) {
    if (e instanceof EngineError && e.reason === 'WRITER_LOCKED') return use.port(dir);
    throw e;
  }
  try {
    return await use.writer(engine);
  } finally {
    engine.close();
  }
}

const WRITER_LOCKED = busy('WRITER_LOCKED');

/**
 * What the engine would answer, before anything is sent to another process:
 * a request for another world, or a body over the world's maxCommandBytes
 * (WORLD_CLOSED instead once the season is over, as the engine orders its checks).
 * Null when the request has to go to the world. Nothing is answered from here
 * when the manifest cannot be read: the world decides then.
 */
function answerLocally(dir: string, request: AcceptRequest, options: Pick<EngineOptions, 'driver' | 'clock'>): AcceptResponse | null {
  let manifest: WorldManifest;
  try {
    const reader = openReader(dir, options.driver === undefined ? {} : { driver: options.driver });
    try {
      manifest = reader.readManifest();
    } finally {
      reader.close();
    }
  } catch {
    return null;
  }
  if (typeof request.worldId === 'string' && request.worldId !== manifest.worldId) return NOT_AVAILABLE;
  if (typeof request.principalId !== 'string') return null;
  if (typeof request.rawBody !== 'string' && !(request.rawBody instanceof Uint8Array)) return null;
  if (rawByteLength(request.rawBody) <= BigInt(manifest.params.limits.maxCommandBytes)) return null;
  const endsAt = manifest.season.endsAt === null ? null : parseInstant(manifest.season.endsAt);
  // an oversized body was never accepted, so it cannot be the re-send of an accepted key
  if (endsAt !== null && (options.clock ?? systemClock).wallNow() >= endsAt) return WORLD_CLOSED;
  return OVERSIZED_COMMAND;
}

/**
 * One-shot submit (CLI `submit`): through an own writer when the world is not
 * running, through the request port when it is. A body over the world's
 * maxCommandBytes is refused here (INVALID_DECLARATION), as the world would,
 * without being sent. BUSY (WRITER_LOCKED) when the lock is held but nobody
 * listens on the port (e.g. another one-shot command is in progress): nothing
 * was delivered. UNAVAILABLE when the port took the request but gave no answer.
 */
export function submitToWorld(
  dir: string,
  request: AcceptRequest,
  options: EngineOptions & PortCallOptions = {},
): Promise<AcceptResponse> {
  return withWriterOrPort<AcceptResponse>(dir, options, {
    writer: (engine) => engine.accept(request),
    port: async (d) => {
      const local = answerLocally(d, request, options);
      if (local !== null) return local;
      const r = await deliverSubmit(d, request, options);
      return r === 'NOT_LISTENING' ? WRITER_LOCKED : r;
    },
  });
}

/**
 * One-shot step (CLI `step`): only as the writer. BUSY (WRITER_LOCKED) while
 * another process holds the writer lock (a running world, another one-shot
 * command); the answer then reports the tick as last read, so the caller can
 * see where the world stands instead of retrying blindly.
 */
export function stepWorld(
  dir: string,
  count: number | bigint,
  options: EngineOptions & { readonly worldId?: string } = {},
): Promise<StepResponse> {
  return withWriterOrPort<StepResponse>(dir, options, {
    writer: (engine) => engine.step(count, options.worldId === undefined ? {} : { worldId: options.worldId }),
    port: (d) => {
      let tick = '0';
      try {
        const reader = openReader(d, options.driver === undefined ? {} : { driver: options.driver });
        try {
          tick = reader.readHead().tick;
        } finally {
          reader.close();
        }
      } catch {
        // the tick could not be read either; the code already says the world is busy
      }
      return { ...WRITER_LOCKED, ticks: '0', tickBefore: tick, tickAfter: tick };
    },
  });
}
