// Trial kit for putting Muses (e.g. real LLM agents) into a fresh G2 world (Phase 2 M3a).
//
//   npx tsx apps/mw/bench/muse-trial.ts start  --dir D --muses alice@s/0,bob@s/2 [--seed fixture|random] [--interval-ms 1000] [--port 8787] [--host 127.0.0.1]
//   npx tsx apps/mw/bench/muse-trial.ts report --dir D [--laws]
//   npx tsx apps/mw/bench/muse-trial.ts stop   --dir D
//
// start  creates D/world with the G2 fixture's Parameters — and the fixture's seed, or with
//        `--seed random` a fresh random seed (node:crypto) that is written nowhere but the operator's
//        record D/trial.json (and the world's own files): never printed, never given to a Muse. A
//        trial with Muses that study the laws of the world (phase3-rules-m3 §4.3, §16) should use it:
//        the fixture's seed is public, and its laws can be computed from it. Starts `mw serve` on it in
//        the background (log in D/serve.log), invites and incarnates one Muse per name@settlement,
//        registers each with its code and writes its Bearer token to D/tokens/<name>.token
//        (owner-only). Prints, per Muse, the URL, the token file and the body.
// report prints, per Muse, its experience by kind, its orders by outcome, what its body holds and
//        where it stands, how far it has read, its contracts (status, terms and their states,
//        escrow), the delegations in force to and from it, its organisations (role, charter,
//        members, treasury, wages, open proposals) and its research (assays, experiments by outcome,
//        proposals by status with the reasons of the rejected ones, APPLYs by outcome, the
//        definitions it made, what it knows, the teach terms it was party to); and whether the world
//        verifies. With --laws, also the laws of the world and the quality of every site (the
//        operator's eyes only: never paste them where a Muse can read them).
// stop   ends the background `mw serve`.
//
// The operator's record (D/trial.json) names each Muse's principal and body, and the seed; it is
// never shown to a Muse. A Muse gets only the URL and its token file. Keep D out of a Muse's reach.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { escrowIdOf, expRange } from '@mw/core';
import type { ExpRow, OrderRow, Stage, WorldState } from '@mw/core';
import { statusViaPort } from '@mw/engine';
import { GatewayStore } from '@mw/mcp';
import { worldLawsOf } from '@mw/monitor';
import { callTool } from '@mw/mcp/client';
import { openReader } from '@mw/store-sqlite';
import { runCli } from '../src/cli.ts';

const MW_BIN = fileURLToPath(new URL('../bin/mw.mjs', import.meta.url));
const G2_PARAMS = fileURLToPath(new URL('../../../fixtures/g2/params.json', import.meta.url));

type TrialMuse = {
  readonly name: string;
  readonly museId: string;
  readonly principal: string;
  readonly settlement: string;
  readonly actorId: string;
  readonly tokenFile: string;
};
type Trial = {
  readonly schema: 'mw-muse-trial-v1';
  readonly dir: string;
  readonly world: string;
  readonly worldId: string;
  readonly url: string;
  readonly pid: number;
  readonly intervalMs: number;
  readonly startedAt: string;
  readonly muses: readonly TrialMuse[];
  /** How the world's seed was chosen; with "random", the seed itself (the operator's record only). Absent in older records: the fixture's. */
  readonly seed?: { readonly source: 'fixture' } | { readonly source: 'random'; readonly value: string };
};

/** A `mw serve` this run started and has not handed over yet: stopped if the start fails half-way. */
let startedServe: number | null = null;

function fail(message: string): never {
  process.stderr.write(`muse-trial: ${message}\n`);
  if (startedServe !== null) {
    try {
      process.kill(startedServe);
    } catch {
      // already gone
    }
  }
  process.exit(2);
}

function print(doc: unknown): void {
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
}

/** Run one `mw` command in this process. `secret` (a seed) is never printed: a failure message shows it as "<secret>". */
async function cli(args: readonly string[], secret?: string): Promise<Record<string, unknown>> {
  const outcome = await runCli([...args]);
  if (outcome.exitCode !== 0) {
    const hide = (text: string): string => (secret === undefined ? text : text.split(secret).join('<secret>'));
    fail(hide(`mw ${args.join(' ')} → ${JSON.stringify(outcome.output)}`));
  }
  return outcome.output;
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string') fail(`${what} is missing`);
  return v;
}

function trialOf(dir: string): Trial {
  const file = join(dir, 'trial.json');
  if (!existsSync(file)) fail(`no trial in ${dir} (start one first)`);
  return JSON.parse(readFileSync(file, 'utf8')) as Trial;
}

async function waitForUrl(log: string, timeoutMs: number): Promise<{ url: string; pid: number; worldId: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
    const line = text.split('\n').find((l) => l.startsWith('{'));
    if (line !== undefined) {
      const doc = JSON.parse(line) as Record<string, unknown>;
      if (doc['code'] !== 'OK' || typeof doc['pid'] !== 'number') fail(`mw serve refused: ${line}`);
      return { url: str(doc['url'], 'url'), pid: doc['pid'], worldId: str(doc['worldId'], 'worldId') };
    }
    if (Date.now() > deadline) fail(`mw serve printed nothing within ${String(timeoutMs)} ms (see ${log})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function start(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      muses: { type: 'string' },
      seed: { type: 'string', default: 'fixture' },
      'interval-ms': { type: 'string', default: '1000' },
      port: { type: 'string', default: '0' },
      host: { type: 'string', default: '127.0.0.1' },
    },
    strict: true,
  });
  if (values.dir === undefined || values.muses === undefined) fail('start needs --dir and --muses name@settlement,...');
  if (values.seed !== 'fixture' && values.seed !== 'random') fail('--seed is fixture (the G2 fixture\'s seed) or random (a fresh seed kept only in D/trial.json)');
  const dir = resolve(values.dir);
  const world = join(dir, 'world');
  if (existsSync(world)) fail(`${world} exists: a trial starts from a fresh world`);
  const muses = values.muses.split(',').map((spec) => {
    const [name, settlement] = spec.split('@');
    if (name === undefined || settlement === undefined || !/^[A-Za-z0-9_-]{1,32}$/.test(name)) fail(`--muses: "${spec}" is not name@settlement`);
    return { name, settlement };
  });
  if (new Set(muses.map((m) => m.name)).size !== muses.length) fail('--muses: a name is given twice');
  mkdirSync(join(dir, 'tokens'), { recursive: true });

  // a random seed goes to `mw init` in this process (no command line shows it) and then only to D/trial.json
  const seed = values.seed === 'random' ? { source: 'random' as const, value: randomBytes(32).toString('hex') } : { source: 'fixture' as const };
  if (seed.source === 'random') await cli(['init', '--dir', world, '--seed', seed.value, '--params', G2_PARAMS], seed.value);
  else await cli(['init', '--fixture', 'G2', '--dir', world]);
  const log = join(dir, 'serve.log');
  const out = openSync(log, 'w');
  const child = spawn(process.execPath, [MW_BIN, 'serve', '--dir', world, '--interval-ms', values['interval-ms'], '--port', values.port, '--host', values.host], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  closeSync(out);
  startedServe = child.pid ?? null;
  const served = await waitForUrl(log, 60_000);
  startedServe = served.pid;

  const records: TrialMuse[] = [];
  for (const m of muses) {
    const invited = await cli(['muse', 'invite', '--dir', world, '--label', m.name]);
    const museId = str(invited['muse'], 'muse');
    const incarnated = await cli(['muse', 'incarnate', '--dir', world, '--muse', museId, '--settlement', m.settlement]);
    const registered = await callTool(served.url, 'register', { code: invited['registrationCode'] }, { token: null });
    if (registered.answer.code !== 'OK' || typeof registered.answer['token'] !== 'string') fail(`register ${m.name}: ${JSON.stringify(registered.answer)}`);
    const tokenFile = join(dir, 'tokens', `${m.name}.token`);
    writeFileSync(tokenFile, `${registered.answer['token']}\n`, { flag: 'wx', mode: 0o600 });
    records.push({ name: m.name, museId, principal: str(incarnated['principal'], 'principal'), settlement: m.settlement, actorId: str(incarnated['actorId'], 'actorId'), tokenFile });
  }
  const trial: Trial = {
    schema: 'mw-muse-trial-v1',
    dir,
    world,
    worldId: served.worldId,
    url: served.url,
    pid: served.pid,
    intervalMs: Number(values['interval-ms']),
    startedAt: new Date().toISOString(),
    muses: records,
    seed,
  };
  writeFileSync(join(dir, 'trial.json'), `${JSON.stringify(trial, null, 2)}\n`, { mode: 0o600 });
  startedServe = null; // handed over: `stop` ends it
  print({
    code: 'OK',
    url: trial.url,
    intervalMs: trial.intervalMs,
    servePid: trial.pid,
    // only where the seed came from: a random one stays in D/trial.json
    seed: seed.source,
    muses: records.map((r) => ({
      name: r.name,
      url: trial.url,
      tokenFile: r.tokenFile,
      body: r.actorId,
      settlement: r.settlement,
      try: `npm run --silent mw -- muse call --url ${trial.url} --token-file ${r.tokenFile} get_self`,
    })),
    report: `npx tsx apps/mw/bench/muse-trial.ts report --dir ${dir}`,
    stop: `npx tsx apps/mw/bench/muse-trial.ts stop --dir ${dir}`,
  });
}

function countBy<T>(items: readonly T[], key: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** A name in Base64 as text. */
const textOf = (nameB64: string): string => Buffer.from(nameB64, 'base64').toString('utf8');

/**
 * The research of one Muse's body (phase3-rules-m3): its assays, its experiments by outcome, its proposals by status
 * with the reasons of the rejected ones, its APPLYs by outcome (one per APPLY op of its orders; an order that failed
 * before reaching it counts under its own reason), the definitions it made, what it knows, and the teach terms of
 * the contracts it was party to, with their state.
 */
function researchOf(state: WorldState, actorId: string, items: readonly ExpRow[], orders: readonly OrderRow[], nameOfActor: (a: string) => string): Record<string, unknown> {
  const research = items.filter((i): i is Extract<ExpRow, { readonly kind: 'research' }> => i.kind === 'research');
  const observed = research.filter((i) => i.event === 'observed').map((i) => i.detail as { readonly outcome?: string; readonly method?: string; readonly place?: string });
  const inventions = state.hasTable('invention') ? state.inventionIdsOf(actorId).flatMap((id) => state.get('invention', id) ?? []) : [];
  const reasons: Record<string, number> = {};
  for (const inv of inventions) if (inv.status === 'rejected') for (const r of inv.reasons) reasons[r.code] = (reasons[r.code] ?? 0) + 1;
  const applies: Record<string, number> = {};
  // a routine's plan is on its order row; a principal's in the command it sent (the inbox row of its issuer)
  const planOf = (o: OrderRow): readonly Stage[] => {
    if (o.plan !== undefined) return o.plan;
    const body = state.get('inbox', o.issuer)?.body;
    return body?.schema === 'command-v1' ? body.plan : [];
  };
  for (const o of orders) {
    const n = planOf(o).reduce((k, st) => k + st.ops.filter((op) => op.kind === 'APPLY').length, 0);
    if (n === 0 || o.status === 'pending' || o.status === 'waiting') continue;
    const outcome = o.reason === null ? o.status : `${o.status}:${o.reason}`;
    applies[outcome] = (applies[outcome] ?? 0) + n;
  }
  const defs = state.hasTable('def') ? state.rows('def').filter((d) => d.inventor === actorId) : [];
  const knows = state.hasTable('know') ? state.knownDefIdsOf(actorId).flatMap((id) => state.get('know', [actorId, id]) ?? []) : [];
  const teach = state
    .rows('contract')
    .filter((c) => c.parties.includes(actorId))
    .flatMap((c) =>
      c.terms.flatMap((t, i) => (t.kind === 'teach' ? [{ contract: c.contractId, contractStatus: c.status, from: nameOfActor(t.from), to: nameOfActor(t.to), def: t.def, name: textOf(state.get('def', t.def)?.nameB64 ?? ''), state: c.termState[i] ?? 'open' }] : [])),
    );
  return {
    assays: research.filter((i) => i.event === 'assayed').length,
    experiments: { total: observed.length, byOutcome: countBy(observed, (d) => d.outcome ?? '?'), byMethodAndPlace: countBy(observed, (d) => `${d.method ?? '?'},${d.place ?? '?'}:${d.outcome ?? '?'}`) },
    findings: state.hasTable('finding') ? state.findingIdsOf(actorId).length : 0,
    proposals: { total: inventions.length, byStatus: countBy(inventions, (i) => i.status), rejectedFor: Object.fromEntries(Object.entries(reasons).sort(([a], [b]) => (a < b ? -1 : 1))) },
    applies,
    made: defs.map((d) => ({ def: d.defId, name: textOf(d.nameB64), place: d.place, inputs: d.inputs, outputs: d.outputs, steps: d.steps.length, flatSteps: d.flatSteps, methods: d.methods, createdTick: d.createdTick })),
    knows: { total: knows.length, byVia: countBy(knows, (k) => k.via), defs: knows.map((k) => ({ def: k.defId, name: textOf(state.get('def', k.defId)?.nameB64 ?? ''), via: k.via, tick: k.tick })) },
    teach,
  };
}

async function report(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { dir: { type: 'string' }, laws: { type: 'boolean', default: false } }, strict: true });
  if (values.dir === undefined) fail('report needs --dir');
  const trial = trialOf(resolve(values.dir));
  const status = await statusViaPort(trial.world, trial.worldId, { timeoutMs: 2000 });
  const reader = openReader(trial.world);
  const store = GatewayStore.open(trial.world, trial.worldId);
  try {
    const state = reader.loadState();
    const tick = state.get('clock', 'clock')?.tick ?? '?';
    const orders = state.rows('order');
    const now = BigInt(tick === '?' ? '0' : tick);
    const authority = state.rows('authority').filter((r) => r.grant !== undefined && r.grant !== null && BigInt(r.fromTick) <= now && (r.untilTick === null || now < BigInt(r.untilTick)));
    const nameOf = (actorId: string): string => trial.muses.find((x) => x.actorId === actorId)?.name ?? actorId;
    const muses = trial.muses.map((m) => {
      const a = m.actorId;
      const muse = state.get('muse', a);
      const items = muse === undefined ? [] : expRange(state, a, 1n, BigInt(muse.expSeq));
      const own = orders.filter((o) => o.actorId === a);
      const body = state.get('body', a);
      const read = store.readPositions(m.principal).find(([actor]) => actor === a)?.[1] ?? 0n;
      return {
        name: m.name,
        body: a,
        experience: { total: items.length, byKind: countBy(items, (i) => i.kind), wake: items.filter((i) => i.attention === 'wake').length, readUpTo: read.toString() },
        orders: {
          theirs: countBy(own.filter((o) => o.issuer[0] === m.principal), (o) => (o.reason === null ? o.status : `${o.status}:${o.reason}`)),
          routine: countBy(own.filter((o) => o.issuer[0] === 'sys/routine'), (o) => (o.reason === null ? o.status : `${o.status}:${o.reason}`)),
        },
        holds: Object.fromEntries(['coin', 'grain', 'ore', 'tools', 'wood'].map((r) => [r, state.get('balance', [a, r])?.qty ?? '0'])),
        vital: state.get('vital', a) ?? null,
        fatigue: state.get('vital', a)?.fatigue ?? null,
        readyTick: body?.readyTick ?? null,
        position: body === undefined ? null : { x: body.x, y: body.y },
        lifespanLeft: body === undefined ? null : (BigInt(body.end) - BigInt(tick === '?' ? '0' : tick)).toString(),
        routine:
          muse?.routine === null || muse === undefined
            ? null
            : {
                runs: muse.routine.runs,
                maxRuns: muse.routine.maxRuns,
                failures: muse.routine.failures,
                stopAfterFailures: muse.routine.stopAfterFailures,
                everyTicks: muse.routine.everyTicks,
                lastRunTick: muse.routine.lastRunTick,
                untilTick: muse.routine.untilTick,
                stopIfHungerAtLeast: muse.routine.stopIfHungerAtLeast,
                plan: muse.routine.plan,
              },
        routineStops: items.flatMap((i) => (i.kind === 'routineStopped' ? [{ tick: i.tick, reason: i.reason, runs: i.runs }] : [])),
        heard: items.flatMap((i) => (i.kind === 'heard' ? [{ tick: i.tick, from: i.speaker, text: Buffer.from(i.textB64, 'base64').toString('utf8') }] : [])),
        contracts: state
          .rows('contract')
          .filter((c) => c.parties.includes(a))
          .map((c) => ({
            contract: c.contractId,
            status: c.reason === null ? c.status : `${c.status}:${c.reason}`,
            proposer: nameOf(c.proposer),
            parties: c.parties.map(nameOf),
            accepted: c.accepted.map(nameOf),
            activeTick: c.activeTick,
            endTick: c.endTick,
            terms: c.terms.map((t, i) => ({ ...t, state: c.termState[i] })),
            escrow: Object.fromEntries(
              ['coin', 'grain', 'ore', 'tools', 'wood'].flatMap((r) => {
                const q = state.get('balance', [escrowIdOf(c.contractId), r])?.qty;
                return q === undefined || q === '0' ? [] : [[r, q]];
              }),
            ),
          })),
        orgs: state
          .rows('org')
          .filter((o) => o.members.some((x) => x.actor === a) || o.invited.includes(a))
          .map((o) => ({
            org: o.orgId,
            name: Buffer.from(o.nameB64, 'base64').toString('utf8'),
            status: o.status,
            role: o.invited.includes(a) ? 'invited' : o.head === a ? 'head' : 'member',
            charter: o.charter,
            members: o.members.map((x) => nameOf(x.actor)),
            treasury: Object.fromEntries(
              ['coin', 'grain', 'ore', 'tools', 'wood'].flatMap((r) => {
                const q = state.get('balance', [o.orgId, r])?.qty;
                return q === undefined || q === '0' ? [] : [[r, q]];
              }),
            ),
            wages: o.wages.map((w) => ({ wageId: w.wageId, to: nameOf(w.to), resource: w.resource, qty: w.qty, everyTicks: w.everyTicks, untilTick: w.untilTick })),
            openProposals: state.rows('proposal').filter((q) => q.org === o.orgId && q.status === 'open').length,
          })),
        research: researchOf(state, a, items, own, nameOf),
        delegations: {
          // others may command this Muse's body / this Muse may command these bodies, now
          given: authority.filter((r) => r.actorId === a).map((r) => ({ to: trial.muses.find((x) => x.principal === r.principalId)?.name ?? 'another principal', ops: r.ops, untilTick: r.untilTick, contract: r.grant?.contract ?? null })),
          received: authority.filter((r) => r.principalId === m.principal).map((r) => ({ body: nameOf(r.actorId), ops: r.ops, untilTick: r.untilTick, contract: r.grant?.contract ?? null })),
        },
      };
    });
    const verified = await runCli(['verify', '--dir', trial.world]);
    print({
      code: 'OK',
      world: trial.world,
      tick,
      running: status.code === 'OK' ? status.running : false,
      verify: { code: verified.output.code, ok: verified.output['ok'] ?? null, verifiedCommits: verified.output['verifiedCommits'] ?? null, storedState: verified.output['storedState'] ?? null },
      seed: trial.seed?.source ?? 'fixture',
      muses,
      // the operator's eyes only, and only when asked for
      ...(values.laws ? { lawsAndGrades: worldLawsOf(state) } : {}),
    });
  } finally {
    store.close();
    reader.close();
  }
}

async function stop(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { dir: { type: 'string' } }, strict: true });
  if (values.dir === undefined) fail('stop needs --dir');
  const trial = trialOf(resolve(values.dir));
  // only the process that serves this world: its request port must answer with this world's id
  const status = await statusViaPort(trial.world, trial.worldId, { timeoutMs: 2000 });
  if (status.code !== 'OK') {
    print({ code: 'OK', stopped: false, detail: 'the world is not being served' });
    return;
  }
  try {
    process.kill(trial.pid);
  } catch (e) {
    fail(`cannot stop process ${String(trial.pid)}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const deadline = Date.now() + 15_000;
  while ((await statusViaPort(trial.world, trial.worldId, { timeoutMs: 1000 })).code === 'OK') {
    if (Date.now() > deadline) fail('the world still answers after 15 s');
    await new Promise((r) => setTimeout(r, 200));
  }
  print({ code: 'OK', stopped: true, pid: trial.pid });
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'start') await start(rest);
else if (command === 'report') await report(rest);
else if (command === 'stop') await stop(rest);
else fail('usage: muse-trial.ts start|report|stop --dir D [...]');
process.exit(0);
