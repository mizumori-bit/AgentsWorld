// A thin MCP client for one tool call (phase2 M3a: `mw muse call`), for agents that cannot add an
// MCP server at runtime. It speaks the 2026-07-28 Streamable HTTP form the gateway serves — one
// POST, no session, the per-request `_meta` envelope — and returns the tool's answer: the canonical
// JSON text the gateway put in the result, and the object it encodes.
//
// It imports nothing from the MCP SDK, so a one-shot call starts quickly.

export const CLIENT_PROTOCOL = '2026-07-28';
const CLIENT_INFO = { name: 'mw-muse-call', version: '0.1.0' };

/** Codes of a tool answer that are not failures of the call. */
export const SUCCESS_CODES: ReadonlySet<string> = new Set(['OK', 'ACCEPTED', 'DUPLICATE']);

export type ToolAnswer = { readonly code: string; readonly retryable: boolean; readonly [field: string]: unknown };

export type CallResult = {
  /** The tool's answer, or the client's own failure in the same shape. */
  readonly answer: ToolAnswer;
  /** The answer's canonical JSON text exactly as the gateway sent it; null for the client's own failures. */
  readonly text: string | null;
};

export type CallToolOptions = {
  /** Bearer token; null for `register`. */
  readonly token: string | null;
  /** Give up after this long (default 30 s). The call may still have been done: re-send it (same key). */
  readonly timeoutMs?: number;
};

function failure(code: 'INVALID_DECLARATION' | 'UNAVAILABLE', detail: string): CallResult {
  return { answer: { code, retryable: code === 'UNAVAILABLE', detail }, text: null };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The JSON-RPC message of a response body: plain JSON, or the last `data:` event of an SSE stream. */
function messageOf(body: string, contentType: string): unknown {
  if (contentType.includes('text/event-stream')) {
    let last: unknown = undefined;
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try {
        last = JSON.parse(line.slice(5).trim());
      } catch {
        // not a JSON event: skipped
      }
    }
    return last;
  }
  return JSON.parse(body);
}

/** Call tool `name` of the gateway at `url` with `args`. Never throws. */
export async function callTool(url: string, name: string, args: Record<string, unknown>, options: CallToolOptions): Promise<CallResult> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return failure('INVALID_DECLARATION', `not a URL: ${url}`);
  }
  if (options.token !== null && !/^[A-Za-z0-9._~+/=-]+$/.test(options.token)) return failure('INVALID_DECLARATION', 'the token has characters a Bearer token cannot have');
  const id = 1;
  let response: Response;
  try {
    response = await fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': CLIENT_PROTOCOL,
        'mcp-method': 'tools/call',
        'mcp-name': name,
        ...(options.token === null ? {} : { authorization: `Bearer ${options.token}` }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': CLIENT_PROTOCOL,
            'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  } catch (e) {
    return failure('UNAVAILABLE', `no answer from ${target.origin}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let body: string;
  try {
    body = await response.text();
  } catch (e) {
    return failure('UNAVAILABLE', `the answer was cut off: ${e instanceof Error ? e.message : String(e)}`);
  }
  let message: unknown;
  try {
    message = messageOf(body, response.headers.get('content-type') ?? '');
  } catch {
    message = undefined;
  }
  if (!isRecord(message)) {
    return failure(response.status >= 500 ? 'UNAVAILABLE' : 'INVALID_DECLARATION', `HTTP ${String(response.status)} without an MCP answer`);
  }
  const error = message['error'];
  if (isRecord(error)) {
    return failure('INVALID_DECLARATION', `MCP error ${String(error['code'])}: ${String(error['message'])}`);
  }
  const result = message['result'];
  const content = isRecord(result) ? result['content'] : undefined;
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = isRecord(first) && typeof first['text'] === 'string' ? first['text'] : null;
  if (text === null) return failure('INVALID_DECLARATION', 'the tool gave no text answer');
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    // e.g. the SDK's own refusal of arguments that do not fit the tool's input schema
    return failure('INVALID_DECLARATION', text);
  }
  if (!isRecord(answer) || typeof answer['code'] !== 'string' || typeof answer['retryable'] !== 'boolean') {
    return failure('INVALID_DECLARATION', 'the tool answer has no code');
  }
  return { answer: answer as ToolAnswer, text };
}

/** Exit value of a tool answer for a CLI: 0 done, 2 refused, 3 try again later. */
export function exitCodeOfAnswer(answer: ToolAnswer): 0 | 2 | 3 {
  if (SUCCESS_CODES.has(answer.code)) return 0;
  return answer.retryable ? 3 : 2;
}
