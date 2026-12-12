// The thin client of `mw muse call`: what it sends, and how it reads every kind of answer.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { callTool, exitCodeOfAnswer } from '../src/client.ts';

type Reply = { status: number; type: string; body: string };
const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function fake(reply: Reply): Promise<{ url: string; seen: { headers: Record<string, unknown>; body: string }[] }> {
  const seen: { headers: Record<string, unknown>; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      res.writeHead(reply.status, { 'content-type': reply.type });
      res.end(reply.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push({ close: () => server.close() });
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`, seen };
}

const answerText = '{"code":"OK","retryable":false,"tick":"3"}';
const result = (text: string): string => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });

describe('mw muse call client', () => {
  it('sends one tools/call with the 2026-07-28 envelope and the Bearer token; returns the answer and its text', async () => {
    const { url, seen } = await fake({ status: 200, type: 'application/json', body: result(answerText) });
    const r = await callTool(url, 'get_self', {}, { token: 'mwt_abc' });
    expect(r).toEqual({ answer: { code: 'OK', retryable: false, tick: '3' }, text: answerText });
    expect(seen[0]!.headers).toMatchObject({ authorization: 'Bearer mwt_abc', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'get_self' });
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ method: 'tools/call', params: { name: 'get_self', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } });
  });

  it('reads an SSE answer too', async () => {
    const { url } = await fake({ status: 200, type: 'text/event-stream', body: `: keep-alive\n\nevent: message\ndata: ${result(answerText)}\n\n` });
    expect((await callTool(url, 'observe', {}, { token: 't' })).answer.code).toBe('OK');
  });

  it('maps what is not a tool answer: MCP errors and schema refusals to INVALID_DECLARATION, no server to UNAVAILABLE', async () => {
    const err = await fake({ status: 400, type: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } }) });
    expect((await callTool(err.url, 'poll', {}, { token: 't' })).answer).toMatchObject({ code: 'INVALID_DECLARATION', retryable: false });
    const plain = await fake({ status: 200, type: 'application/json', body: result('Input validation error: data/max must be >= 1') });
    expect((await callTool(plain.url, 'poll', {}, { token: 't' })).answer).toEqual({ code: 'INVALID_DECLARATION', retryable: false, detail: 'Input validation error: data/max must be >= 1' });
    const down = await fake({ status: 503, type: 'text/plain', body: 'down' });
    expect((await callTool(down.url, 'poll', {}, { token: 't' })).answer.code).toBe('UNAVAILABLE');
    expect((await callTool('http://127.0.0.1:9/mcp', 'poll', {}, { token: 't', timeoutMs: 2000 })).answer).toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    expect((await callTool('not a url', 'poll', {}, { token: 't' })).answer.code).toBe('INVALID_DECLARATION');
    expect((await callTool(down.url, 'poll', {}, { token: 'a b' })).answer.code).toBe('INVALID_DECLARATION');
  });

  it('exit values: 0 done, 2 refused, 3 later', () => {
    for (const code of ['OK', 'ACCEPTED', 'DUPLICATE']) expect(exitCodeOfAnswer({ code, retryable: false })).toBe(0);
    expect(exitCodeOfAnswer({ code: 'UNAUTHORIZED', retryable: false })).toBe(2);
    expect(exitCodeOfAnswer({ code: 'BUSY', retryable: true })).toBe(3);
    expect(exitCodeOfAnswer({ code: 'NOT_INCARNATE', retryable: true })).toBe(3);
  });
});
