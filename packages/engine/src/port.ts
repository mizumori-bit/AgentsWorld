// Local request port of a running world (architecture §4.2).
//
// Transport: Windows named pipe `\\.\pipe\mw-<16 hex>` / Unix socket `<dir>/mw.sock`.
// Framing: one JSON object per line in each direction.
//
//   → {"id":"1","op":"submit","worldId":"…","principalId":"pA","bodyB64":"<base64 of the raw bytes>"}
//   → {"id":"2","op":"status","worldId":"…"}
//   ← {"id":"1","result":{"code":"ACCEPTED","retryable":false,"receipt":{…}}}
//
// A command body crosses the port as base64 of its raw bytes (`bodyB64`), or —
// when the caller holds text rather than bytes — as a JSON string (`bodyText`,
// which round-trips every UTF-16 code unit, lone surrogates included). Either
// way core sees exactly what the client was given; nothing is re-serialized.
//
// Limits (architecture §11), so that no client can make the world buffer
// without bound or starve other clients:
//  - one request per connection at a time: the next line of a connection is
//    not read before the answer to the previous one was handed to the socket
//    (and the socket drained);
//  - at most `maxConnections` connections; another one gets one BUSY line
//    (`reason: "TOO_MANY_CONNECTIONS"`) and is closed;
//  - a line longer than `maxLine` is answered with INVALID_DECLARATION
//    ("request line too long", id null) and skipped up to its newline; the
//    connection stays usable. The engine sizes `maxLine` so that every command
//    within the world's `maxCommandBytes` fits.
//
// The port is a trusted local entrance: whoever can open it chooses the
// principal. It must not be exposed beyond the machine.
import { createHash } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { rawByteLength } from '@mw/canon';
import type { ReadPositions } from './principal.ts';
import { NOT_AVAILABLE, UNAVAILABLE, busy } from './types.ts';
import type { AcceptRequest, AcceptResponse, StatusResponse } from './types.ts';

export const SOCKET_FILE = 'mw.sock';
/** Longest request or response line by default, in UTF-16 code units. */
export const MAX_LINE = 1 << 20;
/** Upper bound of the request line limit, whatever the world's maxCommandBytes (well below V8's string limit). */
const MAX_LINE_CAP = 1 << 28;
export const DEFAULT_PORT_TIMEOUT_MS = 10_000;
/** Connections served at the same time by default. */
export const DEFAULT_MAX_CONNECTIONS = 32;
/** How long a refused connection is kept open to let its client read the refusal. */
const REFUSED_LINGER_MS = 1000;

/**
 * Request line limit for a world: at least MAX_LINE, and long enough for any
 * command of up to `maxCommandBytes` bytes in either encoding (base64: 4/3 of
 * the bytes; JSON text: at most 6 code units per byte) plus the envelope.
 */
export function lineLimitFor(maxCommandBytes: bigint): number {
  const needed = 6n * maxCommandBytes + 65_536n;
  if (needed <= BigInt(MAX_LINE)) return MAX_LINE;
  return needed >= BigInt(MAX_LINE_CAP) ? MAX_LINE_CAP : Number(needed);
}

/**
 * Address of the request port of the world in `dir`.
 * The directory is canonicalized (symlinks, junctions, 8.3 short names) so
 * that every spelling of the same directory yields the same address.
 */
export function portPath(dir: string): string {
  let abs = resolve(dir);
  try {
    abs = realpathSync.native(abs);
  } catch {
    // the directory does not exist (yet): fall back to the lexical absolute path
  }
  if (process.platform === 'win32') {
    const digest = createHash('sha256').update(abs.toLowerCase(), 'utf8').digest('hex');
    return `\\\\.\\pipe\\mw-${digest.slice(0, 16)}`;
  }
  return join(abs, SOCKET_FILE);
}

/** Principal-facing reads of the running world (phase2-gateway §3), answered from the writer's current state. */
export type PrincipalReadOp = 'self' | 'perceive';

export type PortRequest =
  | { readonly op: 'submit'; readonly request: AcceptRequest }
  | { readonly op: 'status'; readonly worldId: string }
  | { readonly op: PrincipalReadOp; readonly worldId: string; readonly principalId: string }
  | { readonly op: 'poll'; readonly worldId: string; readonly principalId: string; readonly positions: ReadPositions; readonly max: number }
  | { readonly op: 'experience'; readonly worldId: string; readonly principalId: string; readonly actorId?: string; readonly from: string; readonly to: string }
  /** phase3-rules-m1 §8, §11: a contract (its parties' owners only), the principal's contracts, a delegated body. */
  | { readonly op: 'contract'; readonly worldId: string; readonly principalId: string; readonly contractId: string }
  | { readonly op: 'contracts'; readonly worldId: string; readonly principalId: string }
  | { readonly op: 'observe'; readonly worldId: string; readonly principalId: string; readonly actorId: string }
  /** phase3-rules-m2 §9: an organisation and a proposal (its members' owners only), the principal's organisations. */
  | { readonly op: 'org'; readonly worldId: string; readonly principalId: string; readonly orgId: string }
  | { readonly op: 'orgs'; readonly worldId: string; readonly principalId: string }
  | { readonly op: 'proposal'; readonly worldId: string; readonly principalId: string; readonly proposalId: string }
  /** phase3-rules-m3 §13: a page of the research of one of the principal's bodies (its owner only), a definition its bodies know, one proposal. */
  | { readonly op: 'research'; readonly worldId: string; readonly principalId: string; readonly actorId?: string; readonly max?: number; readonly before?: string }
  | { readonly op: 'definition'; readonly worldId: string; readonly principalId: string; readonly defId: string }
  | { readonly op: 'invention'; readonly worldId: string; readonly principalId: string; readonly inventionId: string }
  /** The operator's incarnation (phase2-rules-m1 §5): the port is the trusted local entrance of a running world. */
  | { readonly op: 'incarnate'; readonly worldId: string; readonly principalId: string; readonly settlementId: string };

export type PortHandler = (request: PortRequest) => Promise<object> | object;

export type PortServerOptions = {
  /** Longest request line, in UTF-16 code units (default MAX_LINE). */
  readonly maxLine?: number;
  /** Connections served at the same time (default DEFAULT_MAX_CONNECTIONS). */
  readonly maxConnections?: number;
};

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BAD_REQUEST = Object.freeze({ code: 'INVALID_DECLARATION', retryable: false, detail: 'malformed port request' });
const LINE_TOO_LONG = Object.freeze({ code: 'INVALID_DECLARATION', retryable: false, detail: 'request line too long' });
const TOO_MANY_CONNECTIONS = busy('TOO_MANY_CONNECTIONS');

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function decodeRequest(message: Record<string, unknown>): PortRequest | null {
  const worldId = message['worldId'];
  if (typeof worldId !== 'string') return null;
  if (message['op'] === 'status') return { op: 'status', worldId };
  const op = message['op'];
  const principalId = message['principalId'];
  if (typeof principalId !== 'string') return null;
  if (op === 'self' || op === 'perceive') return { op, worldId, principalId };
  if (op === 'poll') {
    const positions = message['positions'];
    const max = message['max'];
    if (!Array.isArray(positions) || typeof max !== 'number' || !Number.isSafeInteger(max)) return null;
    for (const p of positions as unknown[]) if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string' || typeof p[1] !== 'string') return null;
    return { op, worldId, principalId, positions: positions as ReadPositions, max };
  }
  if (op === 'experience') {
    const { actorId, from, to } = message;
    if ((actorId !== undefined && typeof actorId !== 'string') || typeof from !== 'string' || typeof to !== 'string') return null;
    return { op, worldId, principalId, ...(actorId === undefined ? {} : { actorId }), from, to };
  }
  if (op === 'contract') {
    const contractId = message['contractId'];
    if (typeof contractId !== 'string') return null;
    return { op, worldId, principalId, contractId };
  }
  if (op === 'contracts') return { op, worldId, principalId };
  if (op === 'org') {
    const orgId = message['orgId'];
    if (typeof orgId !== 'string') return null;
    return { op, worldId, principalId, orgId };
  }
  if (op === 'orgs') return { op, worldId, principalId };
  if (op === 'proposal') {
    const proposalId = message['proposalId'];
    if (typeof proposalId !== 'string') return null;
    return { op, worldId, principalId, proposalId };
  }
  if (op === 'research') {
    const { actorId, max, before } = message;
    if (actorId !== undefined && typeof actorId !== 'string') return null;
    if (max !== undefined && (typeof max !== 'number' || !Number.isSafeInteger(max))) return null;
    if (before !== undefined && typeof before !== 'string') return null;
    return { op, worldId, principalId, ...(actorId === undefined ? {} : { actorId }), ...(max === undefined ? {} : { max }), ...(before === undefined ? {} : { before }) };
  }
  if (op === 'invention') {
    const inventionId = message['inventionId'];
    if (typeof inventionId !== 'string') return null;
    return { op, worldId, principalId, inventionId };
  }
  if (op === 'definition') {
    const defId = message['defId'];
    if (typeof defId !== 'string') return null;
    return { op, worldId, principalId, defId };
  }
  if (op === 'observe') {
    const actorId = message['actorId'];
    if (typeof actorId !== 'string') return null;
    return { op, worldId, principalId, actorId };
  }
  if (op === 'incarnate') {
    const settlementId = message['settlementId'];
    if (typeof settlementId !== 'string') return null;
    return { op, worldId, principalId, settlementId };
  }
  if (op !== 'submit') return null;
  const b64 = message['bodyB64'];
  const text = message['bodyText'];
  if (typeof b64 === 'string' && text === undefined) {
    if (!BASE64_RE.test(b64)) return null;
    return { op: 'submit', request: { worldId, principalId, rawBody: new Uint8Array(Buffer.from(b64, 'base64')) } };
  }
  if (typeof text === 'string' && b64 === undefined) {
    return { op: 'submit', request: { worldId, principalId, rawBody: text } };
  }
  return null;
}

/** The listening side, owned by the process that holds the writer lock. */
export class PortServer {
  readonly path: string;
  readonly maxLine: number;
  readonly maxConnections: number;
  readonly #handler: PortHandler;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #refused = new Set<Socket>();
  #listening = false;

  constructor(dir: string, handler: PortHandler, options: PortServerOptions = {}) {
    this.path = portPath(dir);
    this.maxLine = options.maxLine ?? MAX_LINE;
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    if (!Number.isSafeInteger(this.maxLine) || this.maxLine < 1) throw new RangeError('maxLine must be a positive integer');
    if (!Number.isSafeInteger(this.maxConnections) || this.maxConnections < 1) throw new RangeError('maxConnections must be a positive integer');
    this.#handler = handler;
    this.#server = createServer((socket) => {
      if (this.#sockets.size >= this.maxConnections) this.#refuse(socket);
      else this.#serve(socket);
    });
  }

  /** Connections being served now. */
  get connections(): number {
    return this.#sockets.size;
  }

  #serve(socket: Socket): void {
    this.#sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    /** Inside a line that was too long: input is dropped up to its newline. */
    let discarding = false;
    /** A request of this connection is being answered; nothing more is read meanwhile. */
    let inFlight = false;

    const answered = (): void => {
      inFlight = false;
      pump();
    };
    const reply = (id: string | null, result: object): void => {
      if (socket.destroyed) return;
      // a client that does not read its answers stops being read as well
      if (socket.write(`${JSON.stringify({ id, result })}\n`)) answered();
      else socket.once('drain', answered);
    };
    const pump = (): void => {
      if (inFlight || socket.destroyed) return;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        inFlight = true;
        socket.pause();
        // a whole over-long line can arrive in one read: the same refusal as for one still arriving
        if (line.length > this.maxLine) reply(null, LINE_TOO_LONG);
        else
          void this.#answer(line).then(({ id, result }) => {
            reply(id, result);
          });
        return;
      }
      if (buffer.length > this.maxLine) {
        buffer = '';
        discarding = true;
        inFlight = true;
        socket.pause();
        reply(null, LINE_TOO_LONG);
        return;
      }
      socket.resume();
    };

    socket.on('data', (chunk: string) => {
      let text = chunk;
      if (discarding) {
        const nl = text.indexOf('\n');
        if (nl === -1) return;
        discarding = false;
        text = text.slice(nl + 1);
      }
      buffer += text;
      pump();
    });
    socket.on('error', () => {
      // a client that vanished mid-request: the commit, if any, stands; the client re-sends its key
    });
    socket.on('close', () => {
      this.#sockets.delete(socket);
    });
  }

  /** One line in, one answer out. Never throws. */
  async #answer(line: string): Promise<{ id: string | null; result: object }> {
    let id: string | null = null;
    try {
      const message: unknown = JSON.parse(line);
      if (!isRecord(message)) return { id, result: BAD_REQUEST };
      if (typeof message['id'] === 'string') id = message['id'];
      const request = decodeRequest(message);
      return { id, result: request === null ? BAD_REQUEST : await this.#handler(request) };
    } catch {
      return { id, result: BAD_REQUEST };
    }
  }

  /**
   * A connection beyond the limit: answer BUSY at once, then drop what the
   * client sends until its first line is complete (so that it is never writing
   * into a closed pipe before it read the answer), and close.
   */
  #refuse(socket: Socket): void {
    this.#refused.add(socket);
    socket.setEncoding('utf8');
    const timer = setTimeout(() => {
      socket.destroy();
    }, REFUSED_LINGER_MS);
    timer.unref();
    socket.on('error', () => {
      // nothing to keep
    });
    socket.on('close', () => {
      clearTimeout(timer);
      this.#refused.delete(socket);
    });
    socket.on('data', (chunk: string) => {
      if (chunk.includes('\n')) socket.end();
    });
    socket.write(`${JSON.stringify({ id: null, result: TOO_MANY_CONNECTIONS })}\n`);
  }

  /** Start listening. On Unix a stale socket file is removed first (the caller holds the writer lock). */
  listen(): Promise<void> {
    if (process.platform !== 'win32') rmSync(this.path, { force: true });
    return new Promise<void>((resolvePromise, reject) => {
      const onError = (e: Error): void => {
        reject(e);
      };
      this.#server.once('error', onError);
      this.#server.listen(this.path, () => {
        this.#server.off('error', onError);
        this.#listening = true;
        resolvePromise();
      });
    });
  }

  /** Stop listening and drop every connection. Safe to call more than once. */
  close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    this.#sockets.clear();
    for (const s of this.#refused) s.destroy();
    this.#refused.clear();
    if (!this.#listening) return Promise.resolve();
    this.#listening = false;
    return new Promise<void>((resolvePromise) => {
      this.#server.close(() => {
        resolvePromise();
      });
    });
  }
}

/** The port could not be reached, or it went away before answering. */
export class PortUnavailableError extends Error {
  /**
   * False when no connection was made at all (nobody listens at the address):
   * the request was certainly not delivered. True when the connection was
   * made: the request may have been delivered, and perhaps committed.
   */
  readonly reached: boolean;

  constructor(message: string, cause?: unknown, reached = true) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PortUnavailableError';
    this.reached = reached;
  }
}

export type PortCallOptions = {
  /** Give up waiting for the response after this long (default 10 s). The request may still have been committed. */
  readonly timeoutMs?: number;
};

/** Send one request line and wait for its response line. Rejects with PortUnavailableError. */
export function callPort(dir: string, message: { readonly [field: string]: unknown }, options: PortCallOptions = {}): Promise<unknown> {
  const path = portPath(dir);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PORT_TIMEOUT_MS;
  return new Promise<unknown>((resolvePromise, reject) => {
    const socket = connect(path);
    let buffer = '';
    let settled = false;
    let connected = false;
    const finish = (error: PortUnavailableError | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error === null) resolvePromise(value);
      else reject(error);
    };
    const timer = setTimeout(() => {
      finish(new PortUnavailableError(`no response from ${path} within ${String(timeoutMs)} ms`, undefined, connected));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      connected = true;
      socket.write(`${JSON.stringify({ ...message, id: '1' })}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl === -1) {
        if (buffer.length > MAX_LINE) finish(new PortUnavailableError('oversized response'));
        return;
      }
      try {
        const reply: unknown = JSON.parse(buffer.slice(0, nl));
        if (!isRecord(reply) || !isRecord(reply['result'])) throw new SyntaxError('malformed reply');
        finish(null, reply['result']);
      } catch (e) {
        finish(new PortUnavailableError('malformed response', e));
      }
    });
    socket.on('error', (e) => {
      finish(new PortUnavailableError(`cannot reach ${path}: ${e.message}`, e, connected));
    });
    socket.on('close', () => {
      finish(new PortUnavailableError(`${path} closed the connection before answering`, undefined, connected));
    });
  });
}

function hasCode(v: unknown): v is { code: string; retryable: boolean } {
  return isRecord(v) && typeof v['code'] === 'string' && typeof v['retryable'] === 'boolean';
}

export type SubmitViaPortOptions = PortCallOptions & {
  /**
   * The world's `maxCommandBytes`. When given, a body over it is answered
   * INVALID_DECLARATION here, exactly as core answers it, without being sent.
   */
  readonly maxCommandBytes?: bigint;
};

/** The answer to a body over `maxCommandBytes` (the same as core's). */
export const OVERSIZED_COMMAND = Object.freeze({
  code: 'INVALID_DECLARATION',
  retryable: false,
  detail: 'raw body exceeds maxCommandBytes',
} as const);

/**
 * Deliver a submit through the port. NOT_LISTENING when no connection could be
 * made (certainly not delivered); UNAVAILABLE when the connection was made but
 * no answer came back (perhaps delivered).
 */
export async function deliverSubmit(
  dir: string,
  request: AcceptRequest,
  options: SubmitViaPortOptions = {},
): Promise<AcceptResponse | 'NOT_LISTENING'> {
  if (options.maxCommandBytes !== undefined && rawByteLength(request.rawBody) > options.maxCommandBytes) return OVERSIZED_COMMAND;
  const body =
    typeof request.rawBody === 'string'
      ? { bodyText: request.rawBody }
      : { bodyB64: Buffer.from(request.rawBody.buffer, request.rawBody.byteOffset, request.rawBody.byteLength).toString('base64') };
  try {
    const result = await callPort(
      dir,
      { op: 'submit', worldId: request.worldId, principalId: request.principalId, ...body },
      options,
    );
    return hasCode(result) ? (result as AcceptResponse) : UNAVAILABLE;
  } catch (e) {
    return e instanceof PortUnavailableError && !e.reached ? 'NOT_LISTENING' : UNAVAILABLE;
  }
}

/**
 * Submit a command to the running world of `dir` through its request port.
 * Never throws: when the port cannot be reached or does not answer, the result
 * is UNAVAILABLE (retryable) — the command may or may not have been accepted,
 * and re-sending the same key is safe.
 */
export async function submitViaPort(dir: string, request: AcceptRequest, options: SubmitViaPortOptions = {}): Promise<AcceptResponse> {
  const r = await deliverSubmit(dir, request, options);
  return r === 'NOT_LISTENING' ? UNAVAILABLE : r;
}

/**
 * A principal-facing read (`self`, `perceive`) of the running world of `dir` through its request
 * port. Never throws: UNAVAILABLE when no port answers or it answers with something malformed.
 */
export async function principalReadViaPort(
  dir: string,
  op: PrincipalReadOp,
  worldId: string,
  principalId: string,
  options: PortCallOptions = {},
): Promise<{ readonly code: string; readonly retryable: boolean }> {
  return requestViaPort(dir, { op, worldId, principalId }, options);
}

/**
 * Any request line (`poll`, `experience`, `incarnate`, …) to the running world of `dir`. Never
 * throws: UNAVAILABLE when no port answers or it answers with something malformed. For a write
 * (`incarnate`) UNAVAILABLE means "perhaps done": the caller re-reads before retrying.
 */
export async function requestViaPort(
  dir: string,
  message: { readonly op: string; readonly worldId: string; readonly [field: string]: unknown },
  options: PortCallOptions = {},
): Promise<{ readonly code: string; readonly retryable: boolean; readonly [field: string]: unknown }> {
  try {
    const result = await callPort(dir, message, options);
    return hasCode(result) ? (result) : UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * Status of the running world of `dir` through its request port.
 * UNAVAILABLE when no port answers, or when it is too busy to (BUSY).
 */
export async function statusViaPort(
  dir: string,
  worldId: string,
  options: PortCallOptions = {},
): Promise<StatusResponse | typeof UNAVAILABLE> {
  try {
    const result = await callPort(dir, { op: 'status', worldId }, options);
    if (!hasCode(result)) return UNAVAILABLE;
    if (result.code === 'OK') return result as StatusResponse;
    return result.code === 'NOT_AVAILABLE' ? NOT_AVAILABLE : UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}
