// A scripted Muse lives one world-year through the gateway only (Phase 2 M3c robustness run).
//
//   npx tsx apps/mw/bench/muse-year.ts [--dir D] [--interval-ms 1] [--ticks 51840] [--seed 1]
//                                      [--absent-days 10-30] [--no-restore]
//
// A fresh G2 world is served by `mw serve` (a child process, this world's writer) at a fast pulse.
// One Muse is invited and incarnated in s/0 and registers with `mw muse call register --save-token`.
// From then on the Muse uses the gateway only, in cycles:
//   return   poll everything with `mw muse call poll --cursor-file F`, then get_self and observe;
//   sitting  walk to the home centre, sell wood / ore (and surplus grain), buy grain if short (and a
//            tool if it has none and can afford one), then a short work tour: fields while it is still
//            short of grain, otherwise what the home market pays most for per WORK (bid x yield where
//            it still buys: ore, wood or grain); not next to the centre; fatigue kept for the routine;
//   leave    set a routine (WORK there, everyTicks a quarter day, stopAfterFailures 3);
//   away     10 to 30 world-days (seeded), the Muse makes no call at all.
// Half-way through the year (unless --no-restore), while it is away, the operator stops `mw serve`,
// archives the world, restores the archive into a new directory, copies the gateway's own table
// (gateway.db, which is not part of a world archive) beside it, and serves the restored world;
// the Muse goes on with the same token and cursor file at the new URL.
//
// Checked: hunger below 3 at every return; the experience read by poll is gap-free and
// duplicate-free across the year; get_experience over the whole range says the same as poll; the
// world verifies at the end (from genesis, the stored state compared). Measured: experience rows per
// day, world.db / gateway.db sizes, the time per poll page, the wall time. One JSON document on
// stdout; exit 0 when every check held, 1 otherwise.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { statusViaPort } from '@mw/engine';
import { GatewayStore } from '@mw/mcp';
import { callTool } from '@mw/mcp/client';
import type { ToolAnswer } from '@mw/mcp/client';
import { runCli } from '../src/cli.ts';

const MW_BIN = fileURLToPath(new URL('../bin/mw.mjs', import.meta.url));
type Resource = 'coin' | 'grain' | 'ore' | 'tools' | 'wood';
type Traded = Exclude<Resource, 'coin'>;

export type YearOptions = {
  /** Working directory (created if missing; must not hold a world yet). */
  readonly dir: string;
  readonly intervalMs: number;
  /** World ticks to live (51840: one G2 year). */
  readonly ticks: number;
  readonly seed: number;
  readonly absentDays: readonly [number, number];
  /** Archive and restore half-way through. */
  readonly restore: boolean;
  /** Progress lines (stderr by default). */
  readonly log?: (line: string) => void;
};

type Item = {
  readonly seq: string;
  readonly tick: string;
  readonly kind: string;
  readonly attention: string;
  readonly status?: string;
  readonly reason?: string | null;
  readonly routine?: boolean;
  readonly runs?: string;
  readonly hunger?: string;
  readonly ate?: boolean;
  readonly taxPaid?: string;
};
type Receipt = { readonly key: string; readonly status: string; readonly reason: string | null };
type SelfView = {
  readonly actorId: string;
  readonly position: { readonly x: string; readonly y: string };
  readonly balances: Readonly<Record<Resource, string>>;
  readonly vital: { readonly hunger: string; readonly fatigue: string; readonly toolWear: string };
  readonly home: string;
  readonly expSeq: string;
  readonly liveOrders: readonly Receipt[];
};
type Site = { readonly x: string; readonly y: string; readonly kind: 'field' | 'woodlot' | 'mine'; readonly avail: string };
type Market = {
  readonly settlementId: string;
  readonly x: string;
  readonly y: string;
  readonly prices: Readonly<Record<Traded, string>>;
  readonly bidDepth: Readonly<Record<Traded, string>>;
  readonly askDepth: Readonly<Record<Traded, string>>;
};
/** A rumour on a centre's board: another market (`about`) as it was at `seenAt`. */
type Board = Market & { readonly about: string; readonly seenAt: string };
type View = {
  readonly sites: readonly Site[];
  readonly markets: readonly Market[];
  readonly boards: readonly Board[];
  readonly map?: { readonly width: string; readonly height: string; readonly passable: readonly string[] };
};
type Op = Readonly<Record<string, string>>;
type Stage = { readonly after: string; readonly ops: readonly Op[] };

type Params = {
  readonly calendar: { readonly ticksPerDay: string; readonly daysPerYear: string; readonly daysPerSeason: string };
  readonly laws: {
    readonly ticksPerStep: string;
    readonly fatigueMax: string;
    readonly yieldField: string;
    readonly yieldWood: string;
    readonly yieldOre: string;
    readonly toolBonus: string;
    readonly fieldCap: string;
    readonly growingSeasons: readonly string[];
  };
  readonly limits: { readonly maxStages: string };
  readonly market: { readonly bidPerMille: string; readonly maxTradeQty: string };
};

export type ReturnRecord = {
  readonly tick: number;
  readonly day: number;
  readonly hunger: number;
  readonly grain: number;
  readonly coin: number;
  readonly wood: number;
  readonly ore: number;
  readonly tools: number;
  readonly fatigue: number;
  readonly items: number;
  readonly awayDays: number;
  readonly routineStop: string | null;
  readonly site: string | null;
};

export type YearReport = {
  readonly code: 'OK' | 'FAILED';
  readonly retryable: false;
  readonly problems: readonly string[];
  readonly dir: string;
  readonly world: string;
  readonly intervalMs: number;
  readonly ticks: number;
  readonly finalTick: number;
  readonly wallMs: number;
  readonly ticksPerSecond: number;
  readonly cycles: number;
  readonly returns: readonly ReturnRecord[];
  readonly hunger: { readonly maxAtReturn: number; readonly daysHungry: number; readonly maxDaily: number };
  readonly experience: {
    readonly items: number;
    readonly perDay: number;
    readonly byKind: Readonly<Record<string, number>>;
    readonly ownOrders: Readonly<Record<string, number>>;
    readonly routineRuns: Readonly<Record<string, number>>;
    readonly routineStops: Readonly<Record<string, number>>;
    readonly gapFree: boolean;
    readonly duplicateFree: boolean;
    readonly getExperienceAgrees: boolean;
  };
  readonly poll: {
    readonly pages: number;
    readonly items: number;
    readonly meanMs: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly maxMs: number;
    /** Whole `mw muse call poll --cursor-file` processes (start-up included), three empty pages at the end. */
    readonly processMs: readonly number[];
  };
  readonly restore: null | { readonly atTick: number; readonly stopMs: number; readonly archiveMs: number; readonly restoreMs: number; readonly restartMs: number };
  readonly sizes: Readonly<Record<string, number>>;
  readonly verify: { readonly code: string; readonly ok: unknown; readonly verifiedCommits: unknown; readonly storedState: unknown; readonly ms: number };
  readonly trade: {
    readonly sold: Readonly<Record<Traded, number>>;
    readonly bought: Readonly<Record<Traded, number>>;
    readonly coinFromTrades: number;
    readonly crafted: number;
    readonly trips: number;
    /** Coin held at the last return of each quarter of the year (null: no return in it). */
    readonly coinByQuarter: readonly (number | null)[];
    readonly coinMax: number;
    readonly taxPaid: number;
  };
  readonly final: { readonly grain: number; readonly coin: number; readonly wood: number; readonly ore: number; readonly tools: number; readonly hunger: number };
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** mulberry32: a small seeded generator for the absences. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function countInto(counts: Record<string, number>, key: string, n = 1): void {
  counts[key] = (counts[key] ?? 0) + n;
}

function sorted(counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
}

const round = (x: number, digits = 1): number => Math.round(x * 10 ** digits) / 10 ** digits;

function sizeOf(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

async function cli(args: string[]): Promise<Record<string, unknown>> {
  const outcome = await runCli(args);
  if (outcome.exitCode !== 0) throw new Error(`mw ${args.join(' ')} → ${JSON.stringify(outcome.output)}`);
  return outcome.output;
}

// ---------------------------------------------------------------------------
// the world's server: `mw serve` as a child process
// ---------------------------------------------------------------------------

type Served = { readonly child: ChildProcess; readonly url: string; readonly worldId: string; readonly world: string };

async function startServe(world: string, intervalMs: number): Promise<Served> {
  const child = spawn(process.execPath, [MW_BIN, 'serve', '--dir', world, '--interval-ms', String(intervalMs), '--port', '0', '--read-limit', '100000', '--write-limit', '100000'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stderr.on('data', (d: Buffer) => {
    err += d.toString('utf8');
  });
  const line = await new Promise<string>((resolveLine, reject) => {
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl >= 0) resolveLine(out.slice(0, nl));
    });
    child.on('exit', (code) => {
      reject(new Error(`mw serve exited (${String(code)}): ${out}${err}`));
    });
  });
  const doc = JSON.parse(line) as Record<string, unknown>;
  if (doc['code'] !== 'OK' || typeof doc['url'] !== 'string' || typeof doc['worldId'] !== 'string') throw new Error(`mw serve refused: ${line}`);
  return { child, url: doc['url'], worldId: doc['worldId'], world };
}

/** Stop the server (a hard stop on Windows, like a crash) and wait until its world no longer answers. */
async function stopServe(s: Served): Promise<void> {
  if (!running(s)) return;
  const exited = new Promise<void>((r) => {
    s.child.on('exit', () => {
      r();
    });
  });
  s.child.kill();
  await exited;
  for (let k = 0; k < 100 && (await statusViaPort(s.world, s.worldId, { timeoutMs: 500 })).code === 'OK'; k++) await sleep(100);
}

/** Whether the server's process is still there (one killed by a signal has a signalCode and no exitCode). */
function running(s: Served): boolean {
  return s.child.exitCode === null && s.child.signalCode === null;
}

async function tickOf(s: Served): Promise<number> {
  const status = await statusViaPort(s.world, s.worldId, { timeoutMs: 5000 });
  if (status.code !== 'OK') throw new Error(`the world does not answer: ${JSON.stringify(status)}`);
  if (status.halted) throw new Error(`the world halted: ${JSON.stringify(status.halt)}`);
  return Number(status.head.tick);
}

// ---------------------------------------------------------------------------
// the scripted Muse
// ---------------------------------------------------------------------------

class ScriptedMuse {
  url: string;
  readonly #token: string;
  readonly tokenFile: string;
  readonly cursorFile: string;
  readonly #pollArgs: string;
  readonly p: Params;
  readonly problems: string[];
  #keys = 0;
  #passable: readonly string[] = [];
  #width = 0;
  #height = 0;
  centre: { x: number; y: number } | null = null;
  /** The home market as last seen at its centre (what pays there). */
  market: Market | null = null;
  readonly sold: Record<Traded, number> = { grain: 0, ore: 0, tools: 0, wood: 0 };
  /** Tools made at the centre (CRAFT) to sell. */
  crafted = 0;
  /** Selling trips to another settlement's market. */
  trips = 0;
  readonly bought: Record<Traded, number> = { grain: 0, ore: 0, tools: 0, wood: 0 };
  /** Coin gained (or spent, when negative) across the trades: sales minus purchases. */
  tradeNet = 0;
  home = '';
  actorId = '';
  // what poll delivered, by seq
  readonly delivered = new Map<number, string>();
  lastSeq = 0;
  gapFree = true;
  duplicateFree = true;
  readonly pageMs: number[] = [];
  pageItems = 0;

  constructor(url: string, tokenFile: string, dir: string, params: Params, problems: string[]) {
    this.url = url;
    this.tokenFile = tokenFile;
    this.#token = readFileSync(tokenFile, 'utf8').trim();
    this.cursorFile = join(dir, 'muse.cursor');
    this.#pollArgs = join(dir, 'poll.json');
    writeFileSync(this.#pollArgs, '{"max":"200"}');
    this.p = params;
    this.problems = problems;
  }

  get ticksPerStep(): number {
    return Number(this.p.laws.ticksPerStep);
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    for (let attempt = 0; ; attempt++) {
      const { answer } = await callTool(this.url, name, args, { token: this.#token });
      if ((answer.code === 'BUSY' || answer.code === 'UNAVAILABLE') && attempt < 100) {
        const wait = typeof answer['retryAfterMs'] === 'string' ? Number(answer['retryAfterMs']) : 50;
        await sleep(Math.min(wait, 2000));
        continue;
      }
      return answer;
    }
  }

  async self(): Promise<{ tick: number; self: SelfView }> {
    const r = await this.call('get_self');
    if (r.code !== 'OK') throw new Error(`get_self: ${JSON.stringify(r)}`);
    return { tick: Number(r['tick']), self: r['self'] as SelfView };
  }

  async observe(map = false): Promise<{ tick: number; view: View }> {
    const r = await this.call('observe', map ? { map: true } : {});
    if (r.code !== 'OK') throw new Error(`observe: ${JSON.stringify(r)}`);
    return { tick: Number(r['tick']), view: r['view'] as View };
  }

  /** Poll until nothing remains, through `mw muse call poll --cursor-file`; checks seq continuity. */
  async pollAll(): Promise<Item[]> {
    const items: Item[] = [];
    for (;;) {
      const t0 = performance.now();
      const outcome = await runCli(['muse', 'call', '--url', this.url, '--token-file', this.tokenFile, 'poll', '--args-file', this.#pollArgs, '--cursor-file', this.cursorFile]);
      outcome.afterOutput?.();
      this.pageMs.push(performance.now() - t0);
      const page = outcome.output;
      if (page.code !== 'OK') {
        if (page.retryable) {
          await sleep(100);
          continue;
        }
        throw new Error(`poll: ${JSON.stringify(page)}`);
      }
      const got = page['items'] as Item[];
      this.pageItems += got.length;
      for (const item of got) {
        const seq = Number(item.seq);
        if (this.delivered.has(seq)) {
          this.duplicateFree = false;
          this.problems.push(`poll delivered seq ${String(seq)} twice`);
        } else if (seq !== this.lastSeq + 1) {
          this.gapFree = false;
          this.problems.push(`poll skipped from seq ${String(this.lastSeq)} to ${String(seq)}`);
        }
        this.delivered.set(seq, JSON.stringify(item));
        this.lastSeq = Math.max(this.lastSeq, seq);
        items.push(item);
      }
      if (page['more'] !== true) return items;
    }
  }

  /** One poll as a whole `mw muse call` process, as a CLI agent makes it; its wall time in ms. */
  async pollAsProcess(): Promise<number> {
    const t0 = performance.now();
    const out = await new Promise<string>((resolveOut, reject) => {
      const child = spawn(process.execPath, [MW_BIN, 'muse', 'call', '--url', this.url, '--token-file', this.tokenFile, 'poll', '--args-file', this.#pollArgs, '--cursor-file', this.cursorFile], { windowsHide: true });
      let text = '';
      child.stdout.on('data', (d: Buffer) => (text += d.toString('utf8')));
      child.on('error', reject);
      child.on('exit', () => {
        resolveOut(text);
      });
    });
    const ms = performance.now() - t0;
    const page = JSON.parse(out) as { code: string; items?: unknown[] };
    if (page.code !== 'OK' || (page.items ?? []).length !== 0) this.problems.push(`a poll as a process: ${out.trim()}`);
    return ms;
  }

  /**
   * The best site in sight to work now: fields while grain is short of the reserve and 40 more,
   * woodlots otherwise (the other kind when none qualifies); stock for at least `minWorks` WORKs;
   * scored by stock and by the walk from where the body stands.
   */
  async bestSite(reserve: number, allowed: (s: Site) => boolean, minWorks: number): Promise<{ site: Site; yield: number } | null> {
    const { self } = await this.self();
    const { view } = await this.observe();
    const at = { x: Number(self.position.x), y: Number(self.position.y) };
    const L = this.p.laws;
    const bonus = Number(self.balances.tools) >= 1 ? Number(L.toolBonus) : 0;
    const yieldOf = (kind: Site['kind']): number => Number(kind === 'field' ? L.yieldField : kind === 'woodlot' ? L.yieldWood : L.yieldOre) + bonus;
    // grain while the body is short of it (the market had none to sell, or no coin to buy it);
    // otherwise what pays most at the home market per WORK (bid x yield, where it still buys)
    const resourceOf = (kind: Site['kind']): Traded => (kind === 'field' ? 'grain' : kind === 'woodlot' ? 'wood' : 'ore');
    const m = this.market;
    // a market takes only a little at a time: no more of a resource once the body holds plenty it cannot sell yet
    const unsold = (kind: Site['kind']): number => Number(self.balances[resourceOf(kind)]) - (kind === 'field' ? reserve : 0);
    const valueOf = (kind: Site['kind']): number =>
      m === null || Number(m.bidDepth[resourceOf(kind)]) < 1 || unsold(kind) >= 40 ? 0 : this.bid(m, resourceOf(kind)) * yieldOf(kind);
    const byValue = (['mine', 'woodlot', 'field'] as const).filter((k) => valueOf(k) > 0).sort((a, b) => valueOf(b) - valueOf(a));
    const kinds: Site['kind'][] = Number(self.balances.grain) < reserve ? ['field', ...byValue.filter((k) => k !== 'field')] : [...byValue, ...(byValue.includes('field') ? [] : ['field' as const])];
    for (const kind of kinds) {
      let best: { site: Site; yield: number; score: number } | null = null;
      for (const s of view.sites) {
        if (s.kind !== kind || !allowed(s) || Number(s.avail) < minWorks * yieldOf(kind)) continue;
        const cells = this.path(at, { x: Number(s.x), y: Number(s.y) });
        if (cells === null) continue;
        const score = Math.min(Number(s.avail), Number(L.fieldCap)) - 3 * cells.length; // stock beyond a full field adds nothing
        if (best === null || score > best.score) best = { site: s, yield: yieldOf(kind), score };
      }
      if (best !== null) return { site: best.site, yield: best.yield };
    }
    return null;
  }

  async learnMap(): Promise<void> {
    const { view } = await this.observe(true);
    const map = view.map;
    if (map === undefined) throw new Error('observe {map:true} gave no map');
    this.#passable = map.passable;
    this.#width = Number(map.width);
    this.#height = Number(map.height);
  }

  #free(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.#width && y < this.#height && this.#passable[y]?.charAt(x) === '1';
  }

  /** The cells of a shortest walk from `from` to `to` (without `from`), or null. */
  path(from: { x: number; y: number }, to: { x: number; y: number }): { x: number; y: number }[] | null {
    const key = (x: number, y: number): number => y * this.#width + x;
    const prev = new Map<number, number>([[key(from.x, from.y), -1]]);
    const queue: [number, number][] = [[from.x, from.y]];
    for (let i = 0; i < queue.length; i++) {
      const [x, y] = queue[i] ?? [-1, -1];
      if (x === to.x && y === to.y) {
        const cells: { x: number; y: number }[] = [];
        for (let k = key(x, y); k !== key(from.x, from.y); k = prev.get(k) ?? key(from.x, from.y)) cells.unshift({ x: k % this.#width, y: Math.floor(k / this.#width) });
        return cells;
      }
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (!this.#free(nx, ny) || prev.has(key(nx, ny))) continue;
        prev.set(key(nx, ny), key(x, y));
        queue.push([nx, ny]);
      }
    }
    return null;
  }

  /** Send one command and wait for its end; the final receipt (by re-sending it: DUPLICATE). */
  async order(plan: readonly Stage[], what: string): Promise<Receipt | null> {
    const { tick, self } = await this.self();
    let span = 0;
    for (const s of plan) span += Number(s.after);
    const command = {
      schema: 'command-v1',
      key: `y-${String(++this.#keys)}`,
      actor: self.actorId,
      expiresTick: String(tick + span + 2 * this.ticksPerStep + 60),
      plan,
    };
    const sent = await this.call('act', { command });
    if (sent.code !== 'ACCEPTED' && sent.code !== 'DUPLICATE') {
      this.problems.push(`${what}: act refused ${JSON.stringify(sent)}`);
      return null;
    }
    for (let k = 0; ; k++) {
      const { self: now } = await this.self();
      if (!now.liveOrders.some((o) => o.key === command.key)) break;
      if (k > 20_000) throw new Error(`${what}: the order never ended`);
      await sleep(10);
    }
    const again = await this.call('act', { command });
    return (again['receipt'] as Receipt | undefined) ?? null;
  }

  async walkTo(to: { x: number; y: number }): Promise<boolean> {
    const maxStages = Number(this.p.limits.maxStages);
    for (let tries = 0; tries < 12; tries++) {
      const { self } = await this.self();
      const at = { x: Number(self.position.x), y: Number(self.position.y) };
      if (at.x === to.x && at.y === to.y) return true;
      const cells = this.path(at, to);
      if (cells === null) {
        this.problems.push(`no way from ${String(at.x)},${String(at.y)} to ${String(to.x)},${String(to.y)}`);
        return false;
      }
      const plan = cells.slice(0, maxStages).map((c, i) => ({ after: i === 0 ? '0' : String(this.ticksPerStep), ops: [{ kind: 'MOVE', toX: String(c.x), toY: String(c.y) }] }));
      await this.order(plan, 'walk');
    }
    return false;
  }

  bid(m: Market, r: Traded): number {
    return Math.max(1, Math.floor((Number(m.prices[r]) * Number(this.p.market.bidPerMille)) / 1000));
  }
}

// ---------------------------------------------------------------------------
// the year
// ---------------------------------------------------------------------------

export async function runMuseYear(o: YearOptions): Promise<YearReport> {
  const log = o.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const started = performance.now();
  const dir = resolve(o.dir);
  mkdirSync(dir, { recursive: true });
  let world = join(dir, 'world');
  if (existsSync(world)) throw new Error(`${world} exists: a year starts from a fresh world`);
  const problems: string[] = [];

  await cli(['init', '--fixture', 'G2', '--dir', world]);
  const params = JSON.parse(readFileSync(fileURLToPath(new URL('../../../fixtures/g2/params.json', import.meta.url)), 'utf8')) as Params;
  const ticksPerDay = Number(params.calendar.ticksPerDay);
  const daysPerYear = Number(params.calendar.daysPerYear);
  const daysPerSeason = Number(params.calendar.daysPerSeason);
  const growing = new Set(params.laws.growingSeasons.map(Number));
  let served = await startServe(world, o.intervalMs);
  log(`serving ${world} at ${served.url}`);
  const timers = { restore: null as YearReport['restore'] };

  try {
    const invited = await cli(['muse', 'invite', '--dir', world, '--label', 'year']);
    const incarnated = await cli(['muse', 'incarnate', '--dir', world, '--muse', String(invited['muse']), '--settlement', 's/0']);
    const tokenFile = join(dir, 'muse.token');
    await cli(['muse', 'call', '--url', served.url, 'register', JSON.stringify({ code: invited['registrationCode'] }), '--save-token', tokenFile]);
    const muse = new ScriptedMuse(served.url, tokenFile, dir, params, problems);
    muse.actorId = String(incarnated['actorId']);

    const random = seeded(o.seed);
    const returns: ReturnRecord[] = [];
    const ownOrders: Record<string, number> = {};
    const routineRuns: Record<string, number> = {};
    const routineStops: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    let daysHungry = 0;
    let taxPaid = 0;
    let maxDaily = 0;
    let cycles = 0;
    let restored = !o.restore;

    const account = (items: readonly Item[]): string | null => {
      let stop: string | null = null;
      for (const i of items) {
        countInto(byKind, i.kind);
        if (i.kind === 'order') countInto(i.routine === true ? routineRuns : ownOrders, i.reason === null || i.reason === undefined ? String(i.status) : `${String(i.status)}:${i.reason}`);
        if (i.kind === 'routineStopped') {
          countInto(routineStops, String(i.reason));
          stop = String(i.reason);
        }
        if (i.kind === 'daily') {
          const h = Number(i.hunger);
          if (h > 0) daysHungry++;
          maxDaily = Math.max(maxDaily, h);
          taxPaid += Number(i.taxPaid ?? '0');
        }
      }
      return stop;
    };

    account(await muse.pollAll());
    await muse.learnMap();
    {
      const { self } = await muse.self();
      muse.home = self.home;
      const { view } = await muse.observe();
      const market = view.markets.find((m) => m.settlementId === self.home);
      if (market === undefined) throw new Error('the home market is not in sight at the start');
      muse.centre = { x: Number(market.x), y: Number(market.y) };
    }

    for (;;) {
      cycles++;
      const { tick } = await muse.self();
      const day = Math.floor(tick / ticksPerDay);
      const dayOfYear = day % daysPerYear;
      // the absence to come, and the grain it and the coming winter need
      const away = o.absentDays[0] + Math.floor(random() * (o.absentDays[1] - o.absentDays[0] + 1));
      const winterStart = Math.max(...[0, 1, 2, 3].filter((s) => !growing.has(s)).map((s) => s * daysPerSeason), 0);
      const winterNeed = growing.size < 4 && dayOfYear + away >= winterStart - 30 ? Math.max(0, daysPerYear - Math.max(dayOfYear, winterStart)) : 0;
      const reserve = away + 10 + winterNeed;
      // the routine of the absence first: it would run between this sitting's orders, away from its site
      const cleared = await muse.call('set_routine', { key: `clear-${String(cycles)}`, routine: null });
      if (cleared.code !== 'ACCEPTED') problems.push(`set_routine null refused: ${JSON.stringify(cleared)}`);
      const site = await sitting(muse, reserve, problems);

      // leave: a routine for the absence
      const leaveTick = (await muse.self()).tick;
      const until = Math.min(leaveTick + away * ticksPerDay, o.ticks);
      if (site !== null) {
        const routine = {
          plan: [{ after: '0', ops: [{ kind: 'WORK', site }] }],
          maxRuns: '1000',
          untilTick: String(until + ticksPerDay),
          stopIfHungerAtLeast: '10',
          everyTicks: String(Math.floor(ticksPerDay / 4)),
          stopAfterFailures: '3',
        };
        const set = await muse.call('set_routine', { key: `routine-${String(cycles)}`, routine });
        if (set.code !== 'ACCEPTED') problems.push(`set_routine refused: ${JSON.stringify(set)}`);
      } else {
        const set = await muse.call('set_routine', { key: `routine-${String(cycles)}`, routine: null });
        if (set.code !== 'ACCEPTED') problems.push(`set_routine null refused: ${JSON.stringify(set)}`);
      }

      // away: no call by the Muse; half-way, the operator archives and restores the world
      if (!restored && until >= o.ticks / 2) {
        while ((await tickOf(served)) < Math.min(until, Math.floor(o.ticks / 2))) await sleep(200);
        const atTick = await tickOf(served);
        log(`tick ${String(atTick)}: stop, archive, restore, serve again`);
        let t0 = performance.now();
        await stopServe(served);
        const stopMs = performance.now() - t0;
        // the gateway's table is not part of the world archive: fold its log in, then copy it over
        GatewayStore.open(world, served.worldId).close();
        t0 = performance.now();
        const archive = join(dir, 'archive-mid');
        await cli(['archive', '--dir', world, '--out', archive]);
        const archiveMs = performance.now() - t0;
        t0 = performance.now();
        const restoredWorld = join(dir, 'world-restored');
        await cli(['restore', '--archive', archive, '--into', restoredWorld]);
        const restoreMs = performance.now() - t0;
        for (const f of readdirSync(world)) if (f.startsWith('gateway.db')) copyFileSync(join(world, f), join(restoredWorld, f));
        t0 = performance.now();
        world = restoredWorld;
        served = await startServe(world, o.intervalMs);
        muse.url = served.url;
        const restartMs = performance.now() - t0;
        timers.restore = { atTick, stopMs: round(stopMs), archiveMs: round(archiveMs), restoreMs: round(restoreMs), restartMs: round(restartMs) };
        restored = true;
      }
      while ((await tickOf(served)) < until) await sleep(200);

      // return
      const items = await muse.pollAll();
      const stop = account(items);
      const { tick: now, self } = await muse.self();
      const rec: ReturnRecord = {
        tick: now,
        day: Math.floor(now / ticksPerDay),
        hunger: Number(self.vital.hunger),
        grain: Number(self.balances.grain),
        coin: Number(self.balances.coin),
        wood: Number(self.balances.wood),
        ore: Number(self.balances.ore),
        tools: Number(self.balances.tools),
        fatigue: Number(self.vital.fatigue),
        items: items.length,
        awayDays: round((until - leaveTick) / ticksPerDay),
        routineStop: stop,
        site,
      };
      returns.push(rec);
      log(`day ${String(rec.day)}: hunger ${String(rec.hunger)}, grain ${String(rec.grain)}, coin ${String(rec.coin)}, wood ${String(rec.wood)}, ore ${String(rec.ore)}, tools ${String(rec.tools)}, ${String(rec.items)} items, routine ${stop ?? 'running'}`);
      if (rec.hunger >= 3) problems.push(`hunger ${String(rec.hunger)} at the return on day ${String(rec.day)}`);
      if (now >= o.ticks) break;
    }
    // the year is over: no routine left behind, the last items read
    await muse.call('set_routine', { key: 'routine-end', routine: null });
    account(await muse.pollAll());

    // get_experience over the whole range says what poll delivered
    let agrees = true;
    const last = muse.lastSeq;
    for (let from = 1; from <= last; from += 200) {
      const to = Math.min(last, from + 199);
      const r = await muse.call('get_experience', { from: String(from), to: String(to) });
      const items = r.code === 'OK' ? (r['items'] as Item[]) : [];
      if (items.length !== to - from + 1) {
        agrees = false;
        problems.push(`get_experience ${String(from)}..${String(to)} gave ${String(items.length)} items (${r.code})`);
        continue;
      }
      for (const item of items) {
        if (muse.delivered.get(Number(item.seq)) !== JSON.stringify(item)) {
          agrees = false;
          problems.push(`get_experience seq ${item.seq} differs from what poll delivered`);
          break;
        }
      }
    }
    if (muse.delivered.size !== last) problems.push(`poll delivered ${String(muse.delivered.size)} items, the last seq is ${String(last)}`);

    const { tick: finalTick, self: finalSelf } = await muse.self();
    const processMs: number[] = [];
    for (let k = 0; k < 3; k++) processMs.push(round(await muse.pollAsProcess()));
    await stopServe(served);
    const t0 = performance.now();
    const verified = await runCli(['verify', '--dir', world]);
    const verifyMs = performance.now() - t0;
    if (verified.exitCode !== 0 || verified.output['ok'] !== true || verified.output['storedState'] !== 'matches') problems.push(`verify: ${JSON.stringify(verified.output)}`);

    const wallMs = performance.now() - started;
    const days = finalTick / ticksPerDay;
    const sizes: Record<string, number> = {};
    for (const [name, d] of [['world', world], ...(world === join(dir, 'world') ? [] : [['worldBeforeRestore', join(dir, 'world')]])] as [string, string][]) {
      for (const f of ['world.db', 'world.db-wal', 'gateway.db', 'gateway.db-wal']) sizes[`${name}/${f}`] = sizeOf(join(d, f));
    }
    const maxAtReturn = Math.max(0, ...returns.map((r) => r.hunger));
    return {
      code: problems.length === 0 ? 'OK' : 'FAILED',
      retryable: false,
      problems,
      dir,
      world,
      intervalMs: o.intervalMs,
      ticks: o.ticks,
      finalTick,
      wallMs: Math.round(wallMs),
      ticksPerSecond: round(finalTick / (wallMs / 1000)),
      cycles,
      returns,
      hunger: { maxAtReturn, daysHungry, maxDaily },
      experience: {
        items: muse.delivered.size,
        perDay: round(muse.delivered.size / days, 2),
        byKind: sorted(byKind),
        ownOrders: sorted(ownOrders),
        routineRuns: sorted(routineRuns),
        routineStops: sorted(routineStops),
        gapFree: muse.gapFree,
        duplicateFree: muse.duplicateFree,
        getExperienceAgrees: agrees,
      },
      poll: {
        pages: muse.pageMs.length,
        items: muse.pageItems,
        meanMs: round(muse.pageMs.reduce((a, b) => a + b, 0) / Math.max(1, muse.pageMs.length)),
        p50Ms: round(quantile(muse.pageMs, 0.5)),
        p95Ms: round(quantile(muse.pageMs, 0.95)),
        maxMs: round(Math.max(0, ...muse.pageMs)),
        processMs,
      },
      restore: timers.restore,
      sizes,
      verify: { code: verified.output.code, ok: verified.output['ok'] ?? null, verifiedCommits: verified.output['verifiedCommits'] ?? null, storedState: verified.output['storedState'] ?? null, ms: Math.round(verifyMs) },
      trade: {
        sold: { ...muse.sold },
        bought: { ...muse.bought },
        coinFromTrades: muse.tradeNet,
        crafted: muse.crafted,
        trips: muse.trips,
        coinByQuarter: [0, 1, 2, 3].map((q) => returns.filter((r) => r.day > q * daysPerSeason && r.day <= (q + 1) * daysPerSeason).at(-1)?.coin ?? null),
        coinMax: Math.max(0, ...returns.map((r) => r.coin)),
        taxPaid,
      },
      final: {
        grain: Number(finalSelf.balances.grain),
        coin: Number(finalSelf.balances.coin),
        wood: Number(finalSelf.balances.wood),
        ore: Number(finalSelf.balances.ore),
        tools: Number(finalSelf.balances.tools),
        hunger: Number(finalSelf.vital.hunger),
      },
    };
  } finally {
    await stopServe(served);
  }
}

/**
 * One sitting: to the home centre and trade there (sell wood, ore and surplus grain; buy grain when
 * short, and a tool when it has none and can afford one), then a short harvest tour (fields while
 * grain is short, woodlots otherwise; never next to the centre; fatigue kept low enough for the
 * routine's first runs), then to the best site near where the tour ended. Returns that site
 * ("x,y") for the routine, or null when there is none worth working.
 */
async function sitting(muse: ScriptedMuse, reserve: number, problems: string[]): Promise<string | null> {
  const centre = muse.centre;
  if (centre === null) throw new Error('the home centre is not known');
  if (!(await muse.walkTo(centre))) problems.push('could not reach the home centre');
  await craftToSell(muse, problems);
  await trade(muse, reserve, problems);
  if (await sellingTrip(muse, problems)) {
    if (!(await muse.walkTo(centre))) problems.push('could not walk back to the home centre');
  }

  const L = muse.p.laws;
  const maxStages = Number(muse.p.limits.maxStages);
  // the routine works about 4 times a day and the body recovers more: leave it room to start
  const fatigueCap = Number(L.fatigueMax) - 4;
  const near = (s: Site): boolean => Math.abs(Number(s.x) - centre.x) + Math.abs(Number(s.y) - centre.y) < 2;
  for (let visit = 0; visit < 3; visit++) {
    const { self } = await muse.self();
    const budget = fatigueCap - Number(self.vital.fatigue);
    if (budget < 1) break;
    const best = await muse.bestSite(reserve, (s) => !near(s), 3);
    if (best === null) break;
    if (!(await muse.walkTo({ x: Number(best.site.x), y: Number(best.site.y) }))) break;
    // the whole plan is tried first: no more WORKs than the stock can serve
    const { view } = await muse.observe();
    const here = view.sites.find((s) => s.x === best.site.x && s.y === best.site.y);
    const avail = here === undefined ? 0 : Number(here.avail);
    const k = Math.min(budget, maxStages, avail < 1 ? 0 : Math.floor((avail - 1) / best.yield) + 1);
    if (k < 1) continue;
    await muse.order(
      Array.from({ length: k }, (_, i) => ({ after: i === 0 ? '0' : '1', ops: [{ kind: 'WORK', site: `${best.site.x},${best.site.y}` }] })),
      'work',
    );
  }
  // the routine's site: the most stock close to here
  const routineSite = await muse.bestSite(reserve, (s) => !near(s), 1);
  if (routineSite === null) return null;
  if (!(await muse.walkTo({ x: Number(routineSite.site.x), y: Number(routineSite.site.y) }))) return null;
  return `${routineSite.site.x},${routineSite.site.y}`;
}

/**
 * From the home centre: when the body still holds plenty (20 or more) of ore or wood that the home
 * market will not take now, read the boards for another market that buys it, walk there, sell what
 * that market takes, and say whether it went. The rumours are old: the depth is checked on arrival.
 */
async function sellingTrip(muse: ScriptedMuse, problems: string[]): Promise<boolean> {
  const centre = muse.centre;
  if (centre === null) return false;
  const { view } = await muse.observe();
  const { self } = await muse.self();
  const maxQty = Number(muse.p.market.maxTradeQty);
  let best: { board: Board; value: number } | null = null;
  for (const board of view.boards) {
    if (board.about === muse.home) continue;
    const cells = muse.path(centre, { x: Number(board.x), y: Number(board.y) });
    if (cells === null) continue;
    let value = 0;
    for (const r of ['ore', 'wood'] as const) {
      const held = Number(self.balances[r]);
      if (held < 20) continue;
      value += Math.min(held, Number(board.bidDepth[r]), 3 * maxQty) * muse.bid(board, r);
    }
    // worth the walk: a step is worth about one coin
    if (value - cells.length >= 60 && (best === null || value > best.value)) best = { board, value };
  }
  if (best === null) return false;
  if (!(await muse.walkTo({ x: Number(best.board.x), y: Number(best.board.y) }))) return true;
  muse.trips++;
  const { view: there } = await muse.observe();
  const market = there.markets.find((m) => m.settlementId === best.board.about);
  if (market === undefined) {
    problems.push(`selling trip: no market at the centre of ${best.board.about}`);
    return true;
  }
  const { self: now } = await muse.self();
  const ops: Op[] = [];
  for (const r of ['ore', 'wood'] as const) {
    let q = Math.min(Number(now.balances[r]), Number(market.bidDepth[r]), 3 * maxQty);
    while (q > 0) {
      ops.push({ kind: 'SELL', resource: r, qty: String(Math.min(q, maxQty)) });
      q -= maxQty;
    }
  }
  if (ops.length === 0) return true;
  const coin = Number(now.balances.coin);
  const done = await muse.order([{ after: '0', ops }], 'selling trip');
  if (done?.status === 'completed') {
    for (const op of ops) muse.sold[op['resource'] as Traded] += Number(op['qty']);
    muse.tradeNet += Number((await muse.self()).self.balances.coin) - coin;
  }
  return true;
}

/**
 * At the home centre: make tools to sell when the market pays more for a tool than its materials
 * cost there (bid(tools) > 2 x ask(wood) + bid(ore), the ore valued at what selling it would bring),
 * as the NPCs do: buy the wood, CRAFT one tool per stage, sell them in the last stage. Keeps one tool
 * when the body has none. Within the ore held, the market's depth and the fatigue left for the routine.
 */
async function craftToSell(muse: ScriptedMuse, problems: string[]): Promise<void> {
  const { view } = await muse.observe();
  const { self } = await muse.self();
  const market = view.markets.find((m) => m.settlementId === muse.home);
  if (market === undefined) return;
  const has = (r: Resource): number => Number(self.balances[r]);
  const woodAsk = Number(market.prices.wood);
  const margin = muse.bid(market, 'tools') - 2 * woodAsk - muse.bid(market, 'ore');
  if (margin < 1) return;
  const keep = has('tools') === 0 ? 1 : 0;
  const woodNeeded = (k: number): number => Math.max(0, 2 * k - has('wood'));
  let k = Math.min(
    has('ore'),
    Number(market.bidDepth.tools) + keep,
    Number(muse.p.limits.maxStages),
    Number(muse.p.laws.fatigueMax) - 4 - Number(self.vital.fatigue),
  );
  while (k > 0 && (woodNeeded(k) > Number(market.askDepth.wood) || woodNeeded(k) * woodAsk > has('coin'))) k--;
  if (k - keep < 1) return;
  const maxQty = Number(muse.p.market.maxTradeQty);
  const buys: Op[] = [];
  for (let left = woodNeeded(k); left > 0; left -= maxQty) buys.push({ kind: 'BUY', resource: 'wood', qty: String(Math.min(left, maxQty)) });
  const plan: Stage[] = Array.from({ length: k }, (_, i) => ({
    after: i === 0 ? '0' : '1',
    ops: [...(i === 0 ? buys : []), { kind: 'CRAFT', recipe: 'tools' }, ...(i === k - 1 ? [{ kind: 'SELL', resource: 'tools', qty: String(k - keep) }] : [])],
  }));
  const done = await muse.order(plan, 'craft to sell');
  if (done === null) problems.push('craft to sell: refused');
  else if (done.status === 'completed') {
    muse.crafted += k;
    muse.sold.tools += k - keep;
    muse.bought.wood += woodNeeded(k);
    muse.tradeNet += Number((await muse.self()).self.balances.coin) - has('coin');
  }
}

/** At the home centre: sell wood, ore and surplus grain; buy grain when short; a tool when there is none. */
async function trade(muse: ScriptedMuse, reserve: number, problems: string[]): Promise<void> {
  const { view } = await muse.observe();
  const { self } = await muse.self();
  const has = (r: Resource): number => Number(self.balances[r]);
  const market = view.markets.find((m) => m.settlementId === muse.home);
  if (market === undefined) {
    problems.push('the home market is not in sight at its centre');
    return;
  }
  muse.market = market;
  const maxQty = Number(muse.p.market.maxTradeQty);
  // one op moves at most maxTradeQty: larger amounts are several ops of the same stage
  const chunks = (kind: 'SELL' | 'BUY', r: Traded, q: number): Op[] => {
    const ops: Op[] = [];
    for (let left = q; left > 0; left -= maxQty) ops.push({ kind, resource: r, qty: String(Math.min(left, maxQty)) });
    return ops;
  };
  let coin = has('coin');
  const sells: Op[] = [];
  for (const [r, want] of [['wood', has('wood')], ['ore', has('ore')], ['grain', has('grain') - (reserve + 80)]] as [Traded, number][]) {
    const q = Math.min(want, Number(market.bidDepth[r]), 3 * maxQty);
    if (q < 1) continue;
    sells.push(...chunks('SELL', r, q));
    coin += q * muse.bid(market, r);
  }
  const ask = (r: Traded): number => Number(market.prices[r]);
  const buys: Op[] = [];
  const short = reserve - has('grain');
  if (short > 0) {
    const q = Math.min(short, Number(market.askDepth.grain), 3 * maxQty, Math.floor(coin / ask('grain')));
    if (q >= 1) {
      buys.push(...chunks('BUY', 'grain', q));
      coin -= q * ask('grain');
    }
  }
  if (has('tools') === 0 && Number(market.askDepth.tools) >= 1 && coin >= ask('tools') + 20) buys.push({ kind: 'BUY', resource: 'tools', qty: '1' });
  const plan: Stage[] = [];
  if (sells.length > 0) plan.push({ after: '0', ops: sells });
  if (buys.length > 0) plan.push({ after: plan.length === 0 ? '0' : '1', ops: buys });
  if (plan.length === 0) return;
  const count = (ops: readonly Op[]): void => {
    for (const op of ops) {
      const r = op['resource'] as Traded;
      (op['kind'] === 'SELL' ? muse.sold : muse.bought)[r] += Number(op['qty']);
    }
  };
  const done = await muse.order(plan, 'trade');
  if (done?.status === 'completed') for (const stage of plan) count(stage.ops);
  // the whole plan is tried first: if the market moved meanwhile, try the stages alone
  if (done?.status === 'failed' && plan.length > 1) {
    for (const stage of plan) {
      const part = await muse.order([{ after: '0', ops: stage.ops }], 'trade (part)');
      if (part?.status === 'completed') count(stage.ops);
    }
  }
  muse.tradeNet += Number((await muse.self()).self.balances.coin) - has('coin');
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      'interval-ms': { type: 'string', default: '1' },
      ticks: { type: 'string', default: '51840' },
      seed: { type: 'string', default: '1' },
      'absent-days': { type: 'string', default: '10-30' },
      'no-restore': { type: 'boolean', default: false },
    },
    strict: true,
  });
  const [lo, hi] = values['absent-days'].split('-').map(Number);
  if (lo === undefined || hi === undefined || !(lo >= 1 && hi >= lo)) throw new Error('--absent-days must be MIN-MAX');
  const report = await runMuseYear({
    dir: values.dir ?? mkdtempSync(join(tmpdir(), 'mw-year-')),
    intervalMs: Number(values['interval-ms']),
    ticks: Number(values.ticks),
    seed: Number(values.seed),
    absentDays: [lo, hi],
    restore: !values['no-restore'],
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.code === 'OK' ? 0 : 1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
