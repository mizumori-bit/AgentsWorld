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
// The port is a trusted local entrance: whoever can open it chooses the
// principal. It must not be exposed beyond the machine.
import { createHash } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { NOT_AVAILABLE, UNAVAILABLE } from './types.ts';
import type { AcceptRequest, AcceptResponse, StatusResponse } from './types.ts';

export const SOCKET_FILE = 'mw.sock';
/** Longest accepted request or response line, in UTF-16 code units. */
export const MAX_LINE = 1 << 20;
export const DEFAULT_PORT_TIMEOUT_MS = 10_000;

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

export type PortRequest =
  | { readonly op: 'submit'; readonly request: AcceptRequest }
  | { readonly op: 'status'; readonly worldId: string };

export type PortHandler = (request: PortRequest) => Promise<object> | object;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BAD_REQUEST = Object.freeze({ code: 'INVALID_DECLARATION', retryable: false, detail: 'malformed port request' });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function decodeRequest(message: Record<string, unknown>): PortRequest | null {
  const worldId = message['worldId'];
  if (typeof worldId !== 'string') return null;
  if (message['op'] === 'status') return { op: 'status', worldId };
  if (message['op'] !== 'submit') return null;
  const principalId = message['principalId'];
  if (typeof principalId !== 'string') return null;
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
  readonly #handler: PortHandler;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  #listening = false;

  constructor(dir: string, handler: PortHandler) {
    this.path = portPath(dir);
    this.#handler = handler;
    this.#server = createServer((socket) => {
      this.#serve(socket);
    });
  }

  #serve(socket: Socket): void {
    this.#sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        void this.#handleLine(socket, line);
      }
      if (buffer.length > MAX_LINE) socket.destroy();
    });
    socket.on('error', () => {
      // a client that vanished mid-request: the commit, if any, stands; the client re-sends its key
    });
    socket.on('close', () => {
      this.#sockets.delete(socket);
    });
  }

  async #handleLine(socket: Socket, line: string): Promise<void> {
    let id: string | null = null;
    let result: object;
    try {
      const message: unknown = JSON.parse(line);
      if (!isRecord(message)) throw new SyntaxError('not an object');
      if (typeof message['id'] === 'string') id = message['id'];
      const request = decodeRequest(message);
      result = request === null ? BAD_REQUEST : await this.#handler(request);
    } catch {
      result = BAD_REQUEST;
    }
    if (!socket.destroyed) socket.write(`${JSON.stringify({ id, result })}\n`);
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
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PortUnavailableError';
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
    const finish = (error: PortUnavailableError | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error === null) resolvePromise(value);
      else reject(error);
    };
    const timer = setTimeout(() => {
      finish(new PortUnavailableError(`no response from ${path} within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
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
      finish(new PortUnavailableError(`cannot reach ${path}: ${e.message}`, e));
    });
    socket.on('close', () => {
      finish(new PortUnavailableError(`${path} closed the connection before answering`));
    });
  });
}

function hasCode(v: unknown): v is { code: string; retryable: boolean } {
  return isRecord(v) && typeof v['code'] === 'string' && typeof v['retryable'] === 'boolean';
}

/**
 * Submit a command to the running world of `dir` through its request port.
 * Never throws: when the port cannot be reached or does not answer, the result
 * is UNAVAILABLE (retryable) — the command may or may not have been accepted,
 * and re-sending the same key is safe.
 */
export async function submitViaPort(dir: string, request: AcceptRequest, options: PortCallOptions = {}): Promise<AcceptResponse> {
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
  } catch {
    return UNAVAILABLE;
  }
}

/** Status of the running world of `dir` through its request port. UNAVAILABLE when no port answers. */
export async function statusViaPort(
  dir: string,
  worldId: string,
  options: PortCallOptions = {},
): Promise<StatusResponse | typeof UNAVAILABLE> {
  try {
    const result = await callPort(dir, { op: 'status', worldId }, options);
    if (!hasCode(result)) return UNAVAILABLE;
    return result.code === 'OK' ? (result as StatusResponse) : NOT_AVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}
