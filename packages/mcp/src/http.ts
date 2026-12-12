// Streamable HTTP for the gateway (phase2-gateway §1): one POST endpoint, no sessions. A plain
// node:http server bridges each request to the SDK's web-standard handler; the Bearer token is
// read here and handed through as `authInfo` (the SDK never reads it itself).
//
// The server listens on the loopback interface unless told otherwise, and then accepts only
// loopback Host and Origin headers (DNS rebinding protection, as the MCP transport spec asks of
// local servers).
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { MuseGateway } from './gateway.ts';

export const MCP_PATH = '/mcp';

export type ServeOptions = {
  /** Interface to listen on (default 127.0.0.1). */
  readonly host?: string;
  /** TCP port (default 0: any free port). */
  readonly port?: number;
  /** Longest request body (default 1 MiB). */
  readonly maxRequestBodySize?: number;
  /** Connections served at the same time (default 64). */
  readonly maxConnections?: number;
};

export type GatewayServer = {
  /** http://host:port/mcp */
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
};

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function hostnameOf(hostHeader: string): string {
  if (hostHeader.startsWith('[')) return hostHeader.slice(1, hostHeader.indexOf(']'));
  const colon = hostHeader.lastIndexOf(':');
  return colon === -1 ? hostHeader : hostHeader.slice(0, colon);
}

function plain(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    size += b.length;
    if (size > limit) return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** Serve `gateway` over Streamable HTTP at `/mcp`. Resolves once listening. */
export async function serveGateway(gateway: MuseGateway, options: ServeOptions = {}): Promise<GatewayServer> {
  const host = options.host ?? '127.0.0.1';
  const maxBody = options.maxRequestBodySize ?? 1 << 20;
  const handler = gateway.handler({ maxRequestBodySize: maxBody });
  const loopbackOnly = LOOPBACK.has(host);

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://gateway.invalid');
    if (url.pathname !== MCP_PATH) {
      plain(res, 404, 'Not found.');
      return;
    }
    const hostHeader = req.headers.host ?? '';
    if (loopbackOnly && !LOOPBACK.has(hostnameOf(hostHeader))) {
      plain(res, 403, 'Forbidden host.');
      return;
    }
    const origin = req.headers.origin;
    if (loopbackOnly && typeof origin === 'string') {
      let originHost = '';
      try {
        originHost = new URL(origin).hostname.replace(/^\[|\]$/g, '');
      } catch {
        // not a URL: refused below
      }
      if (!LOOPBACK.has(originHost)) {
        plain(res, 403, 'Forbidden origin.');
        return;
      }
    }
    const body = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req, maxBody);
    if (body === null) {
      plain(res, 413, 'Request body too large.');
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    }
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' && /^Bearer [A-Za-z0-9._~+/=-]+$/.test(auth) ? auth.slice('Bearer '.length) : null;
    const request = new Request(`http://${hostHeader === '' ? 'localhost' : hostHeader}${req.url ?? MCP_PATH}`, {
      method: req.method ?? 'POST',
      headers,
      signal: abort.signal,
      ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body }),
    });
    const response = await handler.fetch(request, token === null ? {} : { authInfo: { token, clientId: 'muse', scopes: [] } });
    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      outHeaders[name] = value;
    });
    res.writeHead(response.status, outHeaders);
    if (response.body === null) {
      res.end();
      return;
    }
    // streamed (an SSE answer stays open while the handler writes to it)
    Readable.fromWeb(response.body).pipe(res);
  };

  const server: Server = createServer((req, res) => {
    serve(req, res).catch(() => {
      plain(res, 500, 'Internal error.');
    });
  });
  server.maxConnections = options.maxConnections ?? 64;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const shownHost = host.includes(':') ? `[${host}]` : host;
  return {
    url: `http://${shownHost}:${String(port)}${MCP_PATH}`,
    port,
    close: async () => {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
