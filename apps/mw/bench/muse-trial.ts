// Trial kit for putting Muses (e.g. real LLM agents) into a fresh G2 world (Phase 2 M3a).
//
//   npx tsx apps/mw/bench/muse-trial.ts start  --dir D --muses alice@s/0,bob@s/2 [--interval-ms 1000] [--port 8787] [--host 127.0.0.1]
//   npx tsx apps/mw/bench/muse-trial.ts report --dir D
//   npx tsx apps/mw/bench/muse-trial.ts stop   --dir D
//
// start  creates D/world from the G2 fixture, starts `mw serve` on it in the background (log in
//        D/serve.log), invites and incarnates one Muse per name@settlement, registers each with its
//        code and writes its Bearer token to D/tokens/<name>.token (owner-only). Prints, per Muse,
//        the URL, the token file and the body; D/trial.json keeps the operator's record.
// report prints, per Muse, its experience by kind, its orders by outcome, what its body holds and
//        where it stands, how far it has read, its contracts (status, terms and their states,
//        escrow), the delegations in force to and from it, and its organisations (role, charter,
//        members, treasury, wages, open proposals); and whether the world verifies.
// stop   ends the background `mw serve`.
//
// The operator's record (D/trial.json) names each Muse's principal and body; it is never shown to
// a Muse. A Muse gets only the URL and its token file.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { escrowIdOf, expRange } from '@mw/core';
import { statusViaPort } from '@mw/engine';
import { GatewayStore } from '@mw/mcp';
import { callTool } from '@mw/mcp/client';
import { openReader } from '@mw/store-sqlite';
import { runCli } from '../src/cli.ts';

const MW_BIN = fileURLToPath(new URL('../bin/mw.mjs', import.meta.url));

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

async function cli(...args: string[]): Promise<Record<string, unknown>> {
  const outcome = await runCli(args);
  if (outcome.exitCode !== 0) fail(`mw ${args.join(' ')} → ${JSON.stringify(outcome.output)}`);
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
    options: { dir: { type: 'string' }, muses: { type: 'string' }, 'interval-ms': { type: 'string', default: '1000' }, port: { type: 'string', default: '0' }, host: { type: 'string', default: '127.0.0.1' } },
    strict: true,
  });
  if (values.dir === undefined || values.muses === undefined) fail('start needs --dir and --muses name@settlement,...');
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

  await cli('init', '--fixture', 'G2', '--dir', world);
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
    const invited = await cli('muse', 'invite', '--dir', world, '--label', m.name);
    const museId = str(invited['muse'], 'muse');
    const incarnated = await cli('muse', 'incarnate', '--dir', world, '--muse', museId, '--settlement', m.settlement);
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
  };
  writeFileSync(join(dir, 'trial.json'), `${JSON.stringify(trial, null, 2)}\n`);
  startedServe = null; // handed over: `stop` ends it
  print({
    code: 'OK',
    url: trial.url,
    intervalMs: trial.intervalMs,
    servePid: trial.pid,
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

async function report(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { dir: { type: 'string' } }, strict: true });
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
      muses,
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
