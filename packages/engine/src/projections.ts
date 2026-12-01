// Read-side projections on a read-only connection (architecture §7).
//
// Each call reads from one read transaction, so it describes exactly one
// committed boundary. Nothing here takes the writer lock or loads the whole
// world into memory (except `inspect`, the developer dump).
import { isId } from '@mw/canon';
import { publicReceiptOf } from '@mw/core';
import type { AuthorityRow, Head, Key, PublicReceipt, Row } from '@mw/core';
import { META_UNICODE, openReader } from '@mw/store-sqlite';
import type { ReadView, SqlDriver, WorldManifest, WorldReader } from '@mw/store-sqlite';
import { NOT_AVAILABLE } from './types.ts';
import type { NotAvailable } from './types.ts';

export type ObservedActor = {
  readonly actorId: string;
  /** null for an actor without a body. */
  readonly position: { readonly x: string; readonly y: string } | null;
  readonly balances: readonly { readonly resource: string; readonly qty: string }[];
};

export type ObserveResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly tick: string;
      /** Actors the principal currently has machine authority over, by actorId. */
      readonly actors: readonly ObservedActor[];
      /** Public receipts (profile v2 §8.3) of the principal's own commands and cancels, in its own acceptance order (principalSeq). */
      readonly receipts: readonly PublicReceipt[];
    }
  | NotAvailable;

export type ReceiptResponse =
  | { readonly code: 'OK'; readonly retryable: false; readonly receipt: PublicReceipt }
  | NotAvailable;

export type InspectResponse =
  | {
      readonly code: 'OK';
      readonly retryable: false;
      readonly manifest: WorldManifest;
      readonly head: Head;
      readonly unicode: string | null;
      readonly state: { readonly [table: string]: readonly (readonly [Key, Row])[] };
      readonly control: { readonly [table: string]: readonly (readonly [Key, Row])[] };
    }
  | NotAvailable;

/** An authority row in force at `tick`: fromTick <= tick and (untilTick is null or tick < untilTick). */
function inForce(row: AuthorityRow, tick: bigint): boolean {
  if (BigInt(row.fromTick) > tick) return false;
  return row.untilTick === null || tick < BigInt(row.untilTick);
}

function observeIn(view: ReadView, worldId: string, principalId: string, actorId: string | undefined): ObserveResponse {
  if (view.readManifest().worldId !== worldId) return NOT_AVAILABLE;
  if (!isId(principalId) || (actorId !== undefined && !isId(actorId))) return NOT_AVAILABLE;
  const clock = view.get('clock', 'clock');
  if (clock === undefined) return NOT_AVAILABLE;
  const tick = BigInt(clock.tick);
  const authorized = view
    .rowsWithKeyPrefix('authority', principalId)
    .map((e) => e.row)
    .filter((row) => row.principalId === principalId && inForce(row, tick))
    .map((row) => row.actorId);
  // No authority at all, and no authority over the requested actor, are the same answer
  // as an unknown principal or an unknown actor.
  const visible = actorId === undefined ? authorized : authorized.filter((a) => a === actorId);
  if (visible.length === 0) return NOT_AVAILABLE;

  const actors: ObservedActor[] = [];
  for (const id of visible) {
    if (view.get('actor', id) === undefined) continue;
    const body = view.get('body', id);
    actors.push({
      actorId: id,
      position: body === undefined ? null : { x: body.x, y: body.y },
      balances: view
        .rowsWithKeyPrefix('balance', id)
        .filter((e) => e.row.actorId === id)
        .map((e) => ({ resource: e.row.resource, qty: e.row.qty })),
    });
  }
  const receipts: PublicReceipt[] = [];
  for (const entry of view.rowsWithKeyPrefix('inbox', principalId)) {
    if (entry.row.principalId !== principalId) continue;
    const receipt = publicReceiptOf(view, principalId, entry.row.key);
    if (receipt !== undefined) receipts.push(receipt);
  }
  // the principal's own acceptance order (principalSeq): independent of what anybody else did
  receipts.sort((a, b) => (BigInt(a.principalSeq) < BigInt(b.principalSeq) ? -1 : BigInt(a.principalSeq) > BigInt(b.principalSeq) ? 1 : 0));
  return { code: 'OK', retryable: false, tick: clock.tick, actors, receipts };
}

/**
 * Read-only view of a world for the CLI's observe / receipt / inspect.
 * Works while a writer is running (WAL readers never block it).
 */
export class WorldView {
  readonly #reader: WorldReader;

  private constructor(reader: WorldReader) {
    this.#reader = reader;
  }

  /** Throws StoreError (NO_WORLD, UNSUPPORTED_STORE, UNSUPPORTED_SQLITE); map it with `failureOf`. */
  static open(dir: string, options: { readonly driver?: SqlDriver } = {}): WorldView {
    return new WorldView(openReader(dir, options));
  }

  /** The underlying reader, for callers that need raw history (replay, verify, archive). */
  get reader(): WorldReader {
    return this.#reader;
  }

  manifest(): WorldManifest {
    return this.#reader.readManifest();
  }

  head(): Head {
    return this.#reader.readHead();
  }

  /**
   * What `principalId` may see: position and balances of the actors it has
   * authority over (optionally narrowed to one actor), its own receipts, and
   * the current tick. An unknown principal, a principal without authority, an
   * unknown or foreign actor and a wrong worldId all yield the same
   * `{code:"NOT_AVAILABLE",retryable:false}`.
   */
  observe(request: { readonly worldId: string; readonly principalId: string; readonly actorId?: string }): ObserveResponse {
    return this.#reader.withReadSnapshot((view) => observeIn(view, request.worldId, request.principalId, request.actorId));
  }

  /** Receipt of the principal's own (principalId, key). Unknown key, unknown principal and wrong world look the same. */
  receipt(request: { readonly worldId: string; readonly principalId: string; readonly key: string }): ReceiptResponse {
    return this.#reader.withReadSnapshot((view) => {
      if (view.readManifest().worldId !== request.worldId) return NOT_AVAILABLE;
      if (!isId(request.principalId) || !isId(request.key)) return NOT_AVAILABLE;
      const receipt = publicReceiptOf(view, request.principalId, request.key);
      return receipt === undefined ? NOT_AVAILABLE : { code: 'OK', retryable: false, receipt };
    });
  }

  /** Developer-only: the manifest, the head and every row at the current head. Never expose to principals. */
  inspect(request: { readonly worldId?: string } = {}): InspectResponse {
    return this.#reader.withReadSnapshot((view) => {
      const manifest = view.readManifest();
      if (request.worldId !== undefined && request.worldId !== manifest.worldId) return NOT_AVAILABLE;
      const dump = view.dump();
      return {
        code: 'OK',
        retryable: false,
        manifest,
        head: dump.head,
        unicode: view.readMeta(META_UNICODE) ?? null,
        state: dump.state,
        control: dump.control,
      };
    });
  }

  close(): void {
    this.#reader.close();
  }
}
