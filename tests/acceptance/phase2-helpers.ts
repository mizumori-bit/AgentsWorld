// Helpers of the Phase 2 gateway tests: an MCP client the way a Muse would use it (the SDK's own
// client, protocol 2026-07-28, stateless), and a raw HTTP caller for byte-level comparisons.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect } from 'vitest';
import { onCleanup } from './helpers.ts';

export const MODERN = '2026-07-28';
const CLIENT_INFO = { name: 'mw-test-muse', version: '0.0.1' };

export type Answer = { readonly code: string; readonly retryable: boolean; readonly [field: string]: any };

/** A connected MCP client; `token` goes out as "Authorization: Bearer <token>" on every request. */
export async function museClient(url: string, token: string | null = null): Promise<{ client: Client; call: (name: string, args?: object) => Promise<Answer> }> {
  const client = new Client(CLIENT_INFO, { versionNegotiation: { mode: { pin: MODERN } } });
  const transport = new StreamableHTTPClientTransport(new URL(url), token === null ? {} : { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  onCleanup(() => client.close());
  const call = async (name: string, args: object = {}): Promise<Answer> => {
    const r = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const content = r.content as { type: string; text: string }[];
    expect(content).toHaveLength(1);
    const fromText = JSON.parse(content[0]!.text) as Answer;
    // the text and the structured content say the same
    expect(r.structuredContent).toEqual(fromText);
    expect(r.isError === true).toBe(!['OK', 'ACCEPTED', 'DUPLICATE'].includes(fromText.code));
    return fromText;
  };
  return { client, call };
}

/** One tools/call as raw HTTP (the 2026-07-28 per-request envelope); the response body exactly as sent. */
export async function rawCall(url: string, token: string | null, id: number, name: string, args: object = {}, signal?: AbortSignal): Promise<{ status: number; body: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN,
      'mcp-method': 'tools/call',
      'mcp-name': name,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  return { status: response.status, body: await response.text() };
}

/** The tool answer inside a raw response body. */
export function answerOf(body: string): Answer {
  const message = JSON.parse(body) as { result: { content: { text: string }[] } };
  return JSON.parse(message.result.content[0]!.text) as Answer;
}

/** Head fields and internal ids that no principal-facing answer may carry (profile v2 §8.3). */
export const FORBIDDEN_FIELDS = ['commitNo', 'lastAccept', 'lastDelta', 'stateRoot', 'controlRoot', 'logHead', 'acceptSeq', 'enqueueSeq', 'orderId', 'jobId', 'deltaSeq', 'lastOrder'];

export function expectPrincipalFacing(text: string): void {
  for (const f of FORBIDDEN_FIELDS) expect(text, `answer carries ${f}`).not.toContain(`"${f}"`);
}

/** A command-v1 body for a body's single MOVE to (x, y). */
export function moveCommand(key: string, actor: string, x: string, y: string, expiresTick: string): string {
  return `{"schema":"command-v1","key":"${key}","actor":"${actor}","expiresTick":"${expiresTick}","plan":[{"after":"0","ops":[{"kind":"MOVE","toX":"${x}","toY":"${y}"}]}]}`;
}

/** The sight window of an observe answer, compact (rows of terrain letters and passability, like `map`). */
export type WindowCells = { x: string; y: string; width: string; height: string; terrain: string[]; passable: string[] };

/** Whether (x, y) is passable in the window (false outside it). */
export function passableAt(cells: WindowCells, x: number, y: number): boolean {
  const row = cells.passable[y - Number(cells.y)];
  return row !== undefined && row.charAt(x - Number(cells.x)) === '1';
}

/** A passable cell next to (x, y) (Manhattan distance 1) in an observe view. */
export function passableNeighbour(view: { cells: WindowCells }, x: string, y: string): { x: string; y: string } {
  const X = Number(x);
  const Y = Number(y);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    if (passableAt(view.cells, X + dx, Y + dy)) return { x: String(X + dx), y: String(Y + dy) };
  }
  throw new Error(`no passable neighbour of ${x},${y}`);
}

