// The `mw` command line (spec §7, architecture §7).
//
// Every command produces exactly one JSON document and an exit value:
//   0  done (a receipt whose order failed is still a completed query)
//   2  invalid request or access refusal
//   3  temporarily unavailable (BUSY, UNAVAILABLE: retryable)
//   4  history / rule / compatibility verification failure
// Failures carry `code` and `retryable` too. Every command that changes the
// world goes through the same WorldEngine entrance as everything else.
// `run` prints its start-up document and keeps running; if its runner halts,
// it prints one more document (the reason) and exits with that code's value.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalize, isIntString, parseStrict } from '@mw/canon';
import { CorruptHistoryError, InvalidParamsError, defaultRegistry, isG2Params, isTableName, paramsDigestOf } from '@mw/core';
import type * as GatewayPackage from '@mw/mcp';
import type { GatewayService, GatewayStore as GatewayStoreType } from '@mw/mcp';
import type { Head, Key, RuleRegistry, TableName } from '@mw/core';
import {
  WorldEngine,
  WorldView,
  failureOf,
  initWorld,
  portPath,
  requestViaPort,
  statusViaPort,
  stepWorld,
  submitToWorld,
  withWriterOrPort,
} from '@mw/engine';
import type { Halt } from '@mw/engine';
import {
  ArchiveError,
  SqliteHistory,
  bindSnapshot,
  openArchive,
  openReader,
  readSnapshotFile,
  restoreArchive,
  writeArchive,
  writeSnapshot,
} from '@mw/store-sqlite';
import type { ReadView, WorldDump, WorldManifest } from '@mw/store-sqlite';
import { HistoryRangeError, replay, verify } from '@mw/verify';
import type { HistorySource, ReplayOptions, VerifyMismatch, VerifyOptions } from '@mw/verify';
import { collectMetrics } from './metrics.ts';
import { TargetExistsError, runSimulation, seedOf } from './simulate.ts';

export type CliOutput = { readonly code: string; readonly retryable: boolean; readonly [field: string]: unknown };
export type CliOutcome = {
  readonly exitCode: number;
  readonly output: CliOutput;
  /** `run` only: the document was the start-up report and the process must keep running. */
  readonly keepAlive?: boolean;
  /**
   * `run` only: settles if the world stops by itself (its runner halted). The
   * process then prints this second document — the reason — and exits with its
   * exit value, so that a supervisor can restart it. It never settles otherwise.
   */
  readonly ended?: Promise<CliOutcome>;
  /**
   * `muse call poll --cursor-file F` only: to run once the document has been written. It saves the
   * answer's cursor to F, so that F moves on only after the page went out: a process killed in
   * between leaves F as it was, and the next poll delivers the same page again. Throws when F
   * cannot be replaced (F is then unchanged).
   */
  readonly afterOutput?: () => void;
};

/** CLI exit value of a public code (profile §9). */
export function exitCodeOf(code: string): number {
  switch (code) {
    case 'INVALID_DECLARATION':
    case 'NOT_AVAILABLE':
    case 'KEY_REUSED':
    case 'WORLD_CLOSED':
    case 'NO_CHANGE':
    case 'NOT_QUIESCENT':
    case 'DECISION_MISMATCH':
    case 'NOT_ADOPTABLE':
    case 'ALREADY_INCARNATE':
    case 'NO_POPULATION':
      return 2;
    case 'BUSY':
    case 'UNAVAILABLE':
      return 3;
    case 'CORRUPT_HISTORY':
    case 'UNSUPPORTED_VERSION':
      return 4;
    default:
      return 0;
  }
}

/** A request that cannot be understood: unknown command or flag, missing or malformed argument. Exit 2. */
class UsageError extends Error {}

/** A refusal with a ready-made public answer (e.g. `--world` naming another world). */
class Refusal extends Error {
  readonly output: CliOutput;
  constructor(output: CliOutput) {
    super(output.code);
    this.output = output;
  }
}

const NOT_AVAILABLE: CliOutput = { code: 'NOT_AVAILABLE', retryable: false };

const done = (output: CliOutput): CliOutcome => ({ exitCode: exitCodeOf(output.code), output });

type Values = { readonly [name: string]: string | undefined };

function parse(args: readonly string[], names: readonly string[]): Values {
  let parsed: { values: Values; tokens: readonly { kind: string; name?: string }[] };
  try {
    const options = Object.fromEntries(names.map((n) => [n, { type: 'string' as const }]));
    parsed = parseArgs({ args: [...args], options, strict: true, allowPositionals: false, tokens: true });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : 'malformed arguments');
  }
  // every flag takes one value: a repeated flag is ambiguous, never "the last one wins"
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || token.name === undefined) continue;
    if (seen.has(token.name)) throw new UsageError(`--${token.name} is given more than once`);
    seen.add(token.name);
  }
  return parsed.values;
}

function need(values: Values, name: string): string {
  const v = values[name];
  if (v === undefined || v === '') throw new UsageError(`--${name} is required`);
  return v;
}

function intOption(values: Values, name: string): bigint | undefined {
  const v = values[name];
  if (v === undefined) return undefined;
  if (!isIntString(v)) throw new UsageError(`--${name} must be a non-negative integer`);
  return BigInt(v);
}

function sameWorld(expected: string | undefined, actual: string): void {
  if (expected !== undefined && expected !== actual) throw new Refusal(NOT_AVAILABLE);
}

function readInput(path: string, what: string): Uint8Array {
  try {
    return readFileSync(path);
  } catch (e) {
    throw new UsageError(`cannot read ${what} ${path} (${e instanceof Error ? e.message : 'error'})`);
  }
}

const registry = (): RuleRegistry => defaultRegistry();

// ---------------------------------------------------------------------------
// init / step / submit / run
// ---------------------------------------------------------------------------

/** Fixture worlds: the directory of each one's seed.txt and params.json. */
const FIXTURES: { readonly [name: string]: URL } = {
  G1: new URL('../../../fixtures/g1/', import.meta.url),
  G2: new URL('../../../fixtures/g2/', import.meta.url),
};

function init(args: readonly string[]): CliOutcome {
  const v = parse(args, ['fixture', 'dir', 'seed', 'params', 'world-id', 'lineage-id', 'season-ends-at', 'world']);
  const dir = need(v, 'dir');
  let seed: string | undefined;
  let params: unknown;
  if (v['fixture'] !== undefined) {
    const fixture = Object.hasOwn(FIXTURES, v['fixture']) ? FIXTURES[v['fixture']] : undefined;
    if (fixture === undefined) throw new UsageError(`unknown fixture ${v['fixture']} (known: ${Object.keys(FIXTURES).join(', ')})`);
    seed = readFileSync(new URL('seed.txt', fixture), 'utf8').trim();
    params = parseStrict(readFileSync(new URL('params.json', fixture)));
  }
  if (v['seed'] !== undefined) seed = v['seed'];
  if (v['params'] !== undefined) {
    try {
      params = parseStrict(readInput(v['params'], 'params file'));
    } catch (e) {
      if (e instanceof UsageError) throw e;
      throw new UsageError(`params file is not strict JSON without numbers (${e instanceof Error ? e.message : 'error'})`);
    }
  }
  if (seed === undefined || params === undefined) throw new UsageError('give --fixture G1|G2, or both --seed and --params');
  if (v['world'] !== undefined && v['world-id'] !== undefined && v['world'] !== v['world-id']) throw new Refusal(NOT_AVAILABLE);
  const worldId = v['world-id'] ?? v['world'];
  const created = initWorld(dir, {
    seed,
    params,
    ...(worldId === undefined ? {} : { worldId }),
    ...(v['lineage-id'] === undefined ? {} : { lineageId: v['lineage-id'] }),
    ...(v['season-ends-at'] === undefined ? {} : { season: { endsAt: v['season-ends-at'] } }),
  });
  const m = created.manifest;
  return done({
    code: 'OK',
    retryable: false,
    worldId: m.worldId,
    lineageId: m.lineageId,
    season: m.season,
    genesis: {
      genDigest: m.gen,
      rulesDigest: m.rules,
      paramsDigest: paramsDigestOf(m.params),
      stateRoot: created.head.stateRoot,
      controlRoot: created.head.controlRoot,
      logHead: created.head.logHead,
    },
    head: created.head,
  });
}

/** worldId of the world in `dir`, after checking `--world` against it. */
function worldOf(dir: string, expected: string | undefined): WorldManifest {
  const reader = openReader(dir);
  try {
    const manifest = reader.readManifest();
    sameWorld(expected, manifest.worldId);
    return manifest;
  } finally {
    reader.close();
  }
}

async function step(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'count', 'world']);
  const dir = need(v, 'dir');
  const count = intOption(v, 'count') ?? 1n;
  if (count < 1n) throw new UsageError('--count must be at least 1');
  const world = worldOf(dir, v['world']);
  // No retry here and none wanted: a tick has no idempotency key. The answer says where the world stood before and after.
  return done(await stepWorld(dir, count, { registry: registry(), worldId: world.worldId }));
}

async function submit(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'as', 'file', 'world']);
  const dir = need(v, 'dir');
  const principalId = need(v, 'as');
  const rawBody = readInput(need(v, 'file'), 'command file');
  const world = worldOf(dir, v['world']);
  // The bytes of the file go to the engine untouched; when a `run` holds the world, they travel through its request port.
  return done(await submitToWorld(dir, { worldId: world.worldId, principalId, rawBody }, { registry: registry() }));
}

async function run(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'interval-ms', 'world']);
  const dir = need(v, 'dir');
  const interval = intOption(v, 'interval-ms') ?? 1000n;
  if (interval < 1n || interval > 86_400_000n) throw new UsageError('--interval-ms must be between 1 and 86400000');
  const engine = WorldEngine.open(dir, { registry: registry() });
  let end: (outcome: CliOutcome) => void = () => undefined;
  const ended = new Promise<CliOutcome>((resolve) => {
    end = resolve;
  });
  // A halted runner takes nothing until it is restarted, and restarting is the supervisor's job:
  // release the world (writer lock, request port) and end the process with the reason.
  const onHalt = (halt: Halt): void => {
    const status = engine.status();
    engine.close();
    end(
      done({
        code: halt.code,
        retryable: halt.retryable,
        reason: 'HALTED',
        running: false,
        halt,
        worldId: engine.worldId,
        ...(status.code === 'OK' ? { head: status.head, runner: status.runner, commitFailures: status.commitFailures } : {}),
      }),
    );
  };
  try {
    sameWorld(v['world'], engine.worldId);
    await engine.run({ intervalMs: Number(interval), onHalt });
  } catch (e) {
    engine.close();
    throw e;
  }
  const stop = (): void => {
    engine.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return {
    exitCode: 0,
    keepAlive: true,
    ended,
    output: {
      code: 'OK',
      retryable: false,
      running: true,
      worldId: engine.worldId,
      intervalMs: Number(interval),
      port: portPath(dir),
      pid: process.pid,
      head: engine.head(),
    },
  };
}

// ---------------------------------------------------------------------------
// serve / muse (phase2-gateway: the Muse gateway over MCP)
// ---------------------------------------------------------------------------

/** The gateway package, loaded only by the commands that use it (the MCP SDK is not small). */
async function gatewayModule(): Promise<typeof GatewayPackage> {
  return import('@mw/mcp');
}

async function openGatewayStore(dir: string, worldId: string): Promise<GatewayStoreType> {
  return (await gatewayModule()).GatewayStore.open(dir, worldId);
}

function limitOption(values: Values, name: string): number | undefined {
  const v = intOption(values, name);
  if (v === undefined) return undefined;
  if (v < 1n || v > 100_000n) throw new UsageError(`--${name} must be between 1 and 100000`);
  return Number(v);
}

/**
 * `mw serve`: the Muse gateway of a g2 world (MCP, Streamable HTTP, stateless). With `--mode auto`
 * (the default) this process becomes the world's writer and runs it in real time when nobody holds
 * it, and attaches to the request port of the running world otherwise; `--mode attach` only attaches.
 * Prints its start-up document and keeps running, like `run`.
 */
async function serve(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'host', 'port', 'interval-ms', 'mode', 'read-limit', 'write-limit', 'world']);
  const dir = need(v, 'dir');
  const port = intOption(v, 'port') ?? 0n;
  if (port > 65_535n) throw new UsageError('--port must be between 0 and 65535');
  const interval = intOption(v, 'interval-ms') ?? 1000n;
  if (interval < 1n || interval > 86_400_000n) throw new UsageError('--interval-ms must be between 1 and 86400000');
  const mode = v['mode'] ?? 'auto';
  if (mode !== 'auto' && mode !== 'attach') throw new UsageError('--mode must be auto or attach');
  const reads = limitOption(v, 'read-limit');
  const writes = limitOption(v, 'write-limit');
  worldOf(dir, v['world']);
  let end: (outcome: CliOutcome) => void = () => undefined;
  const ended = new Promise<CliOutcome>((resolve) => {
    end = resolve;
  });
  let service: GatewayService | null = null;
  const onHalt = (halt: Halt): void => {
    const s = service;
    void (s === null ? Promise.resolve() : s.close()).then(() => {
      end(done({ code: halt.code, retryable: halt.retryable, reason: 'HALTED', serving: false, halt }));
    });
  };
  const { startGatewayService } = await gatewayModule();
  service = await startGatewayService(dir, {
    host: v['host'] ?? '127.0.0.1',
    port: Number(port),
    intervalMs: Number(interval),
    attachOnly: mode === 'attach',
    engine: { registry: registry() },
    limits: { ...(reads === undefined ? {} : { readsPerMinute: reads }), ...(writes === undefined ? {} : { writesPerMinute: writes }) },
    onHalt,
  });
  const running = service;
  const stop = (): void => {
    void running.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return {
    exitCode: 0,
    keepAlive: true,
    ended,
    output: {
      code: 'OK',
      retryable: false,
      serving: true,
      mode: running.mode,
      url: running.url,
      worldId: running.worldId,
      intervalMs: running.mode === 'writer' ? Number(interval) : null,
      readsPerMinute: running.gateway.limits.readsPerMinute,
      writesPerMinute: running.gateway.limits.writesPerMinute,
      pid: process.pid,
    },
  };
}

/** `mw muse invite`: a new Muse and its one-time registration code (printed once; only its hash is kept). */
async function museInvite(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'principal', 'label', 'world']);
  const dir = need(v, 'dir');
  const manifest = worldOf(dir, v['world']);
  const principalId = v['principal'];
  if (principalId !== undefined) {
    // a Muse may be bound at once to a principal the Parameters name (a genesis body, e.g. pA in G2)
    const principals = isG2Params(manifest.params) ? Object.keys(manifest.params.principals) : [];
    if (!principals.includes(principalId)) throw new UsageError(`--principal must be one of the world's principals (${principals.join(', ')})`);
  }
  const store = await openGatewayStore(dir, manifest.worldId);
  try {
    const invited = store.invite({
      nowMs: Date.now(),
      ...(v['label'] === undefined ? {} : { label: v['label'] }),
      ...(principalId === undefined ? {} : { principalId }),
    });
    return done({ code: 'OK', retryable: false, muse: invited.museId, registrationCode: invited.code, principal: principalId ?? null });
  } finally {
    store.close();
  }
}

/**
 * `mw muse incarnate`: one person of a settlement's background population becomes the body of the
 * Muse (phase2-rules-m1 §5). The Muse gets an opaque principal ID from the gateway table first (if
 * it has none); the world records only that ID. Through this process's own writer when the world is
 * not running, through the request port of the running world otherwise.
 */
async function museIncarnate(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'muse', 'settlement', 'world']);
  const dir = need(v, 'dir');
  const museId = need(v, 'muse');
  const settlementId = need(v, 'settlement');
  const manifest = worldOf(dir, v['world']);
  const store = await openGatewayStore(dir, manifest.worldId);
  let principalId: string;
  try {
    if (store.muse(museId) === null) throw new Refusal(NOT_AVAILABLE);
    principalId = store.principalFor(museId);
  } finally {
    store.close();
  }
  const result = await withWriterOrPort<CliOutput>(dir, { registry: registry() }, {
    writer: (engine) => engine.incarnate(principalId, settlementId),
    port: (d) => requestViaPort(d, { op: 'incarnate', worldId: manifest.worldId, principalId, settlementId }),
  });
  return done({ ...result, muse: museId, principal: principalId });
}

/**
 * `mw muse call --url URL (--token T | --token-file F) TOOL ['<json args>' | --args-file F|-]`: one
 * MCP tool call to a Muse gateway, for an agent that cannot add an MCP server at runtime. Prints
 * the tool's answer (its canonical JSON) as the one document, and exits 0 when it succeeded, 2 when
 * it was refused, 3 when it can be tried again later. `register` needs no token; with
 * `--save-token F` its token goes to the new file F (owner-only) instead of the screen.
 * `poll --cursor-file F` keeps the reading position in F: F's cursor is sent if F exists, and the
 * cursor of an OK answer replaces F once the answer has been printed (phase2-trial-2 §3).
 */
async function museCall(args: readonly string[]): Promise<CliOutcome> {
  const names = ['url', 'token', 'token-file', 'args-file', 'save-token', 'cursor-file', 'timeout-ms'];
  let parsed: { values: Values; positionals: string[]; tokens: readonly { kind: string; name?: string }[] };
  try {
    const options = Object.fromEntries(names.map((n) => [n, { type: 'string' as const }]));
    parsed = parseArgs({ args: [...args], options, strict: true, allowPositionals: true, tokens: true });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : 'malformed arguments');
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || token.name === undefined) continue;
    if (seen.has(token.name)) throw new UsageError(`--${token.name} is given more than once`);
    seen.add(token.name);
  }
  const v = parsed.values;
  const [tool, inline, ...extra] = parsed.positionals;
  if (tool === undefined || extra.length > 0) throw new UsageError("usage: mw muse call --url URL (--token T | --token-file F) TOOL ['<json args>' | --args-file F] [--cursor-file F (poll)]");
  const url = need(v, 'url');
  if (v['token'] !== undefined && v['token-file'] !== undefined) throw new UsageError('give at most one of --token and --token-file');
  let token: string | null = v['token'] ?? null;
  // relative paths are the caller's: npm runs scripts from the package root and says where it was called from in INIT_CWD
  const base = process.env['INIT_CWD'] ?? process.cwd();
  const local = (path: string | undefined): string | undefined => (path === undefined || path === '-' ? path : resolve(base, path));
  const tokenFile = local(v['token-file']);
  if (tokenFile !== undefined) token = Buffer.from(readInput(tokenFile, 'token file')).toString('utf8').trim();
  if (token === null && tool !== 'register') throw new UsageError('give --token or --token-file (only register goes without)');
  if (inline !== undefined && v['args-file'] !== undefined) throw new UsageError('give the arguments inline or with --args-file, not both');
  let text = inline ?? '{}';
  const argsFile = local(v['args-file']);
  if (argsFile !== undefined) text = argsFile === '-' ? readFileSync(0, 'utf8') : Buffer.from(readInput(argsFile, 'arguments file')).toString('utf8');
  let toolArgs: unknown;
  try {
    toolArgs = JSON.parse(text);
  } catch {
    throw new UsageError('the arguments must be a JSON object');
  }
  if (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs)) throw new UsageError('the arguments must be a JSON object');
  const saveTo = local(v['save-token']);
  if (saveTo !== undefined) {
    if (tool !== 'register') throw new UsageError('--save-token goes with register only');
    // checked before the code is spent: a token that cannot be saved would be lost
    if (existsSync(saveTo)) throw new UsageError(`${saveTo} exists already`);
  }
  const cursorFile = v['cursor-file'] === '-' ? undefined : local(v['cursor-file']);
  let sentCursor: string | null = null;
  if (v['cursor-file'] !== undefined) {
    if (tool !== 'poll') throw new UsageError('--cursor-file goes with poll only');
    if (cursorFile === undefined) throw new UsageError('--cursor-file needs a file name');
    if (Object.hasOwn(toolArgs, 'cursor')) throw new UsageError('give the cursor in the arguments or with --cursor-file, not both');
    sentCursor = readCursorFile(cursorFile);
    if (sentCursor !== null) toolArgs = { ...toolArgs, cursor: sentCursor };
  }
  const timeout = intOption(v, 'timeout-ms');
  const { callTool, exitCodeOfAnswer } = await import('@mw/mcp/client');
  const result = await callTool(url, tool, toolArgs as Record<string, unknown>, { token, ...(timeout === undefined ? {} : { timeoutMs: Number(timeout) }) });
  let output: CliOutput = result.answer;
  if (saveTo !== undefined && result.answer.code === 'OK' && typeof result.answer['token'] === 'string') {
    writeFileSync(saveTo, `${result.answer['token']}\n`, { flag: 'wx', mode: 0o600 });
    output = { code: 'OK', retryable: false, tokenFile: saveTo };
  }
  const next = result.answer['cursor'];
  if (cursorFile !== undefined && result.answer.code === 'OK' && typeof next === 'string' && next !== sentCursor) {
    return {
      exitCode: exitCodeOfAnswer(output),
      output,
      afterOutput: () => {
        replaceFile(cursorFile, `${next}\n`);
      },
    };
  }
  return { exitCode: exitCodeOfAnswer(output), output };
}

/**
 * The cursor kept in `path` (`muse call --cursor-file`), or null when there is no such file yet (its
 * directory must exist, or the cursor of the answer could not be saved).
 */
function readCursorFile(path: string): string | null {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    if (statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() !== true) throw new UsageError(`the directory of ${path} does not exist`);
    return null;
  }
  if (!stat.isFile()) throw new UsageError(`${path} is not a file`);
  const cursor = Buffer.from(readInput(path, 'cursor file')).toString('utf8').trim();
  if (cursor === '') throw new UsageError(`${path} is empty (delete it to poll without a cursor)`);
  return cursor;
}

/** Replace `path` with `text` atomically: a new owner-only file beside it, flushed, then renamed over it. */
function replaceFile(path: string, text: string): void {
  const temp = join(dirname(path), `.${basename(path)}.${String(process.pid)}-${randomBytes(4).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw new Error(`the cursor could not be saved to ${path}, which keeps the one before (${e instanceof Error ? e.message : String(e)}); the next poll delivers this page again`, { cause: e });
  }
}

const MUSE_COMMANDS: { readonly [name: string]: (args: readonly string[]) => CliOutcome | Promise<CliOutcome> } = {
  invite: museInvite,
  incarnate: museIncarnate,
  call: museCall,
};

function muse(args: readonly string[]): CliOutcome | Promise<CliOutcome> {
  const [sub, ...rest] = args;
  const command = sub !== undefined && Object.hasOwn(MUSE_COMMANDS, sub) ? MUSE_COMMANDS[sub] : undefined;
  if (command === undefined) throw new UsageError(`mw muse <${Object.keys(MUSE_COMMANDS).join('|')}> [--flag value ...]`);
  return command(rest);
}

// ---------------------------------------------------------------------------
// receipt / observe / inspect / metrics
// ---------------------------------------------------------------------------

function withView<T>(dir: string, fn: (view: WorldView) => T): T {
  const view = WorldView.open(dir);
  try {
    return fn(view);
  } finally {
    view.close();
  }
}

function receipt(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'as', 'key', 'world']);
  const principalId = need(v, 'as');
  const key = need(v, 'key');
  return withView(need(v, 'dir'), (view) => done(view.receipt({ worldId: v['world'] ?? view.manifest().worldId, principalId, key })));
}

function observe(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'as', 'actor', 'world']);
  const principalId = need(v, 'as');
  return withView(need(v, 'dir'), (view) =>
    done(
      view.observe({
        worldId: v['world'] ?? view.manifest().worldId,
        principalId,
        ...(v['actor'] === undefined ? {} : { actorId: v['actor'] }),
      }),
    ),
  );
}

function inspect(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'at-commit', 'world']);
  const dir = need(v, 'dir');
  const atCommit = intOption(v, 'at-commit');
  if (atCommit === undefined) {
    return withView(dir, (view) => done(view.inspect(v['world'] === undefined ? {} : { worldId: v['world'] })));
  }
  // a past boundary is reconstructed from the recorded history, never from the current rows
  const reader = openReader(dir);
  try {
    return reader.withReadSnapshot((view) => {
      const manifest = view.readManifest();
      sameWorld(v['world'], manifest.worldId);
      const result = replay(new SqliteHistory(view), { atCommit });
      const dump = result.state.dump();
      return done({ code: 'OK', retryable: false, manifest, atCommit: result.commitNo, head: result.head, state: dump.state, control: dump.control });
    });
  } finally {
    reader.close();
  }
}

async function metrics(args: readonly string[]): Promise<CliOutcome> {
  const v = parse(args, ['dir', 'world']);
  const dir = need(v, 'dir');
  const stored = collectMetrics(dir);
  sameWorld(v['world'], stored.worldId);
  // a running world also reports its live figures through the request port
  const live = await statusViaPort(dir, stored.worldId, { timeoutMs: 1000 });
  return done({ code: 'OK', retryable: false, ...stored, live: live.code === 'OK' ? live : null });
}

// ---------------------------------------------------------------------------
// snapshot / archive / restore
// ---------------------------------------------------------------------------

function snapshot(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'out', 'world']);
  const dir = need(v, 'dir');
  const out = need(v, 'out');
  worldOf(dir, v['world']);
  return done({ code: 'OK', retryable: false, ...writeSnapshot(dir, out) });
}

function archive(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'out', 'world']);
  const dir = need(v, 'dir');
  const out = need(v, 'out');
  worldOf(dir, v['world']);
  const result = writeArchive(dir, out, { registry: registry() });
  const m = result.manifest;
  return done({
    code: 'OK',
    retryable: false,
    path: result.path,
    manifestDigest: result.manifestDigest,
    worldId: m.world.worldId,
    lineageId: m.world.lineageId,
    genesisHash: m.genesisHash,
    firstCommitNo: m.firstCommitNo,
    lastCommitNo: m.lastCommitNo,
    tick: m.tick,
    lastDelta: m.lastDelta,
    stateRoot: m.stateRoot,
    controlRoot: m.controlRoot,
    logHead: m.logHead,
    rulesDependencies: m.rulesDependencies,
    files: m.files,
  });
}

/** The target exists and is a file or a directory with something in it. */
function occupied(path: string): boolean {
  try {
    return !statSync(path).isDirectory() || readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

function restore(args: readonly string[]): CliOutcome {
  const v = parse(args, ['archive', 'into', 'world']);
  const from = need(v, 'archive');
  const into = need(v, 'into');
  try {
    const result = restoreArchive(from, into, { registry: registry(), ...(v['world'] === undefined ? {} : { expectWorldId: v['world'] }) });
    return done({ code: 'OK', retryable: false, ...result });
  } catch (e) {
    // A restore that failed on an I/O error while the target filled up meanwhile lost a race (another
    // restore or init got there first). Re-running it cannot succeed: a request error, not "unavailable".
    if (failureOf(e).code === 'UNAVAILABLE' && occupied(into)) {
      throw new Refusal({
        code: 'INVALID_DECLARATION',
        retryable: false,
        reason: 'TARGET_NOT_EMPTY',
        detail: `${into} is no longer an empty directory (${e instanceof Error ? e.message : 'error'})`,
      });
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// replay / verify
// ---------------------------------------------------------------------------

type Opened = {
  readonly source: HistorySource;
  readonly kind: 'dir' | 'archive';
  /** Commit of the starting snapshot, when --from-snapshot was given. */
  readonly fromSnapshot: bigint | undefined;
  /** The database view, for checks against the stored rows (dir only). */
  readonly view: ReadView | null;
};

/**
 * Open the history named by --dir or --archive, bind an optional snapshot to
 * it, and run `fn` while the source is readable (one read transaction for a database).
 */
function withHistory<T>(v: Values, fn: (opened: Opened) => T): T {
  const dir = v['dir'];
  const archiveDir = v['archive'];
  if ((dir === undefined) === (archiveDir === undefined)) throw new UsageError('give exactly one of --dir and --archive');
  const snapshotArg = v['from-snapshot'];

  if (archiveDir !== undefined) {
    const opened = openArchive(archiveDir, { registry: registry(), ...(v['world'] === undefined ? {} : { expectWorldId: v['world'] }) });
    let fromSnapshot: bigint | undefined;
    if (snapshotArg !== undefined) {
      if (isIntString(snapshotArg)) {
        fromSnapshot = BigInt(snapshotArg); // a snapshot inside the archive, by its commit number
      } else {
        const bound = bindSnapshot(readSnapshotFile(snapshotArg), opened.manifest.world);
        opened.history.withSnapshot(bound);
        fromSnapshot = BigInt(bound.commitNo);
      }
    }
    return fn({ source: opened.history, kind: 'archive', fromSnapshot, view: null });
  }

  const reader = openReader(dir ?? '');
  try {
    return reader.withReadSnapshot((view) => {
      const world = view.readManifest();
      sameWorld(v['world'], world.worldId);
      const snapshots = snapshotArg === undefined ? [] : [bindSnapshot(readSnapshotFile(snapshotArg), world)];
      const first = snapshots[0];
      return fn({
        source: new SqliteHistory(view, snapshots),
        kind: 'dir',
        fromSnapshot: first === undefined ? undefined : BigInt(first.commitNo),
        view,
      });
    });
  } finally {
    reader.close();
  }
}

function replayCommand(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'archive', 'at-tick', 'at-commit', 'from-snapshot', 'world']);
  const atTick = intOption(v, 'at-tick');
  const atCommit = intOption(v, 'at-commit');
  if (atTick !== undefined && atCommit !== undefined) throw new UsageError('give at most one of --at-tick and --at-commit');
  return withHistory(v, (opened) => {
    const target = atTick !== undefined ? { atTick } : atCommit !== undefined ? { atCommit } : ({ resume: true } as const);
    const options: ReplayOptions = { ...target, ...(opened.fromSnapshot === undefined ? {} : { fromSnapshot: opened.fromSnapshot }) };
    const result = replay(opened.source, options);
    return done({
      code: 'OK',
      retryable: false,
      source: opened.kind,
      target: atTick !== undefined ? { atTick: atTick.toString() } : atCommit !== undefined ? { atCommit: atCommit.toString() } : { resume: true },
      basis: result.basis,
      startCommitNo: result.startCommitNo,
      appliedCommits: result.appliedCommits,
      commitNo: result.commitNo,
      head: result.head,
    });
  });
}

function firstDifferingRow(expected: { state: WorldDump['state']; control: WorldDump['control'] }, actual: WorldDump): { table: TableName; key: Key } | null {
  for (const domain of ['state', 'control'] as const) {
    // the tables of either dump (the world's table set, whatever its generator)
    for (const table of [...new Set([...Object.keys(expected[domain]), ...Object.keys(actual[domain])])].sort()) {
      if (!isTableName(table)) continue;
      const want = new Map((expected[domain][table] ?? []).map(([k, row]) => [canonicalize(k), { key: k, row: canonicalize(row) }]));
      const have = new Map((actual[domain][table] ?? []).map(([k, row]) => [canonicalize(k), { key: k, row: canonicalize(row) }]));
      for (const id of [...new Set([...want.keys(), ...have.keys()])].sort()) {
        const w = want.get(id);
        const h = have.get(id);
        if (w?.row !== h?.row) return { table, key: (w ?? h)?.key ?? id };
      }
    }
  }
  return null;
}

/**
 * After the history verified: do the rows and the head stored in the database
 * belong to that history? A row changed behind the log is reported with its
 * local key (table, key), like a mismatch inside the history.
 */
function storedStateMismatch(view: ReadView, source: HistorySource, head: Head): VerifyMismatch | null {
  const mismatch = (field: string | null, table: TableName | null, key: Key | null, detail: string): VerifyMismatch => ({
    commitNo: head.commitNo,
    kind: null,
    what: 'record',
    field,
    table,
    key,
    detail,
  });
  if (canonicalize(view.readHead()) !== canonicalize(head)) {
    return mismatch('head', null, null, 'the stored head is not the head of the verified history');
  }
  try {
    view.loadState();
    return null;
  } catch (e) {
    if (!(e instanceof CorruptHistoryError)) throw e;
    let where: { table: TableName; key: Key } | null = null;
    try {
      where = firstDifferingRow(replay(source, { atCommit: BigInt(head.commitNo) }).state.dump(), view.dump());
    } catch {
      // the stored rows cannot even be read as rows; the message of the load failure has to do
    }
    return mismatch('rows', where?.table ?? e.table, where?.key ?? e.key, `the stored rows do not belong to the verified history (${e.message})`);
  }
}

function verifyCommand(args: readonly string[]): CliOutcome {
  const v = parse(args, ['dir', 'archive', 'through-commit', 'from-snapshot', 'world']);
  const through = intOption(v, 'through-commit');
  return withHistory(v, (opened) => {
    const options: VerifyOptions = {
      ...(through === undefined ? {} : { throughCommit: through }),
      ...(opened.fromSnapshot === undefined ? {} : { fromSnapshot: opened.fromSnapshot }),
    };
    const result = verify(opened.source, registry(), options);
    const base = { retryable: false, source: opened.kind };
    if (!result.ok) return done({ ...result, ...base });
    const last = opened.source.lastCommitNo();
    if (opened.view !== null && last !== null && BigInt(result.throughCommit) === last) {
      const stored = storedStateMismatch(opened.view, opened.source, result.head);
      if (stored !== null) {
        const { head: _head, throughCommit: _through, ...common } = result;
        return done({ ...common, ...base, ok: false, code: 'CORRUPT_HISTORY', mismatch: stored });
      }
      return done({ ...result, ...base, storedState: 'matches' });
    }
    return done({ ...result, ...base, storedState: 'not-compared' });
  });
}

// ---------------------------------------------------------------------------
// simulate (phase1-observation §1: accelerated runs with the monitor; no world is created)
// ---------------------------------------------------------------------------

function positiveInt(values: Values, name: string): number | undefined {
  const v = intOption(values, name);
  if (v === undefined) return undefined;
  if (v < 1n || v > 1_000_000n) throw new UsageError(`--${name} must be between 1 and 1000000`);
  return Number(v);
}

function simulateCommand(args: readonly string[]): CliOutcome {
  const v = parse(args, ['params', 'fixture', 'seeds', 'years', 'days', 'out', 'every', 'repeat']);
  let params: unknown;
  if ((v['params'] === undefined) === (v['fixture'] === undefined)) throw new UsageError('give exactly one of --params and --fixture');
  if (v['fixture'] !== undefined) {
    const fixture = Object.hasOwn(FIXTURES, v['fixture']) ? FIXTURES[v['fixture']] : undefined;
    if (fixture === undefined) throw new UsageError(`unknown fixture ${v['fixture']} (known: ${Object.keys(FIXTURES).join(', ')})`);
    params = parseStrict(readFileSync(new URL('params.json', fixture)));
  } else {
    try {
      params = parseStrict(readInput(need(v, 'params'), 'params file'));
    } catch (e) {
      if (e instanceof UsageError) throw e;
      throw new UsageError(`params file is not strict JSON without numbers (${e instanceof Error ? e.message : 'error'})`);
    }
  }
  const seeds = need(v, 'seeds')
    .split(',')
    .map((s) => {
      const seed = seedOf(s.trim());
      if (seed === null) throw new UsageError(`seed ${s} is neither 64 hex digits nor a decimal number`);
      return seed;
    });
  if (new Set(seeds).size !== seeds.length) throw new UsageError('a seed is given twice');
  const years = positiveInt(v, 'years');
  const days = positiveInt(v, 'days');
  if ((years === undefined) === (days === undefined)) throw new UsageError('give exactly one of --years and --days');
  const every = positiveInt(v, 'every');
  const repeat = positiveInt(v, 'repeat');
  let result: ReturnType<typeof runSimulation>;
  try {
    result = runSimulation({
      params,
      seeds,
      years: years ?? 0,
      ...(days === undefined ? {} : { days }),
      outDir: need(v, 'out'),
      ...(every === undefined ? {} : { every }),
      ...(repeat === undefined ? {} : { repeat }),
      registry: registry(),
      onProgress: (line) => process.stderr.write(`${line}\n`),
    });
  } catch (e) {
    if (e instanceof InvalidParamsError || e instanceof TypeError || e instanceof TargetExistsError) throw new UsageError(e.message);
    throw e;
  }
  return done({
    code: 'OK',
    retryable: false,
    outDir: result.outDir,
    summaryFile: result.summaryFile,
    seeds: result.seeds.map((s) => ({
      seed: s.seed,
      ok: s.ok,
      error: s.error,
      file: s.file,
      days: s.days,
      wallSeconds: s.wallSeconds,
      population: s.final.map((x) => x.population),
      invariantsHeld: s.invariants.heldEveryDay,
      determinism: s.determinism,
      chronicle: s.chronicle,
    })),
  });
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

const COMMANDS: { readonly [name: string]: (args: readonly string[]) => CliOutcome | Promise<CliOutcome> } = {
  init,
  step,
  submit,
  receipt,
  observe,
  inspect,
  snapshot,
  archive,
  restore,
  replay: replayCommand,
  verify: verifyCommand,
  metrics,
  run,
  simulate: simulateCommand,
  serve,
  muse,
};

export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS);

/** A failure of the gateway table (by name: the gateway package is loaded lazily). */
function isGatewayStoreError(e: unknown): e is Error & { readonly code: string } {
  return e instanceof Error && e.name === 'GatewayStoreError' && typeof (e as { code?: unknown }).code === 'string';
}

function failure(e: unknown): CliOutcome {
  if (e instanceof Refusal) return done(e.output);
  if (e instanceof UsageError) return done({ code: 'INVALID_DECLARATION', retryable: false, detail: e.message });
  if (isGatewayStoreError(e)) return done({ code: e.code, retryable: e.code === 'UNAVAILABLE', reason: 'GATEWAY_TABLE', detail: e.message });
  if (e instanceof HistoryRangeError) return done({ code: 'INVALID_DECLARATION', retryable: false, reason: 'OUT_OF_RANGE', detail: e.message });
  const f = failureOf(e);
  const detail = e instanceof Error ? e.message : 'unknown failure';
  // a snapshot or archive of another world is answered exactly like every other world mismatch
  if (e instanceof ArchiveError && e.code === 'NOT_AVAILABLE') return done(NOT_AVAILABLE);
  const local =
    e instanceof CorruptHistoryError ? { commitNo: e.commitNo, table: e.table, key: e.key } : e instanceof ArchiveError ? { check: e.check } : {};
  return done({ code: f.code, retryable: f.retryable, reason: f.reason, ...local, detail });
}

/**
 * Commands whose answer goes to a principal (profile v2 §8.3 "主体向けの応答"). Their documents carry
 * only the public receipt, the current tick and the principal's own actors: never a Head field
 * (commitNo, lastAccept, lastDelta, enqueueSeq, roots, logHead), which would expose world-wide activity.
 */
export const PRINCIPAL_FACING: ReadonlySet<string> = new Set(['submit', 'receipt', 'observe']);

/**
 * The failure document of a principal-facing command: the public code and its fixed reason only.
 * The operator's diagnostics of `failure` (a commit number, the table and key of a corrupt row, the
 * archive check, free-text detail from the store) are left out — they can name world-wide positions.
 * A usage error stays explained: it is about the caller's own arguments.
 */
function principalFailure(e: unknown): CliOutcome {
  if (e instanceof Refusal) return done(e.output);
  if (e instanceof UsageError) return done({ code: 'INVALID_DECLARATION', retryable: false, detail: e.message });
  if (e instanceof ArchiveError && e.code === 'NOT_AVAILABLE') return done(NOT_AVAILABLE);
  const f = failureOf(e);
  return done({ code: f.code, retryable: f.retryable, reason: f.reason });
}

/** Run one `mw` invocation. Never throws: every outcome is a document and an exit value. */
export async function runCli(argv: readonly string[]): Promise<CliOutcome> {
  const [name, ...rest] = argv;
  try {
    if (name === undefined || name === 'help' || name === '--help') {
      const usage = { usage: 'mw <command> [--flag value ...]', commands: COMMAND_NAMES };
      if (name === undefined) return done({ code: 'INVALID_DECLARATION', retryable: false, detail: 'no command given', ...usage });
      return done({ code: 'OK', retryable: false, ...usage });
    }
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (command === undefined) throw new UsageError(`unknown command ${name} (known: ${COMMAND_NAMES.join(', ')})`);
    return await command(rest);
  } catch (e) {
    return name !== undefined && PRINCIPAL_FACING.has(name) ? principalFailure(e) : failure(e);
  }
}

/** The one document a command prints: UTF-8 JSON on a single line. */
export function render(output: CliOutput): string {
  return `${JSON.stringify(output, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))}\n`;
}
