// AC-14: what a principal can see does not depend on what it is not allowed to see,
// nor on what other principals do (profile v2 §6.4, §8.3 "主体向けの応答").
//
// Every answer given to pA — submit responses, receipts, observe and every refusal — is
// compared BYTE FOR BYTE between worlds in which pA does exactly the same things while
// everything pA must not see differs: other parties' funding, unseen terrain, the world
// ids, an extra principal, and other principals' activity, including another principal
// acting BEFORE pA and another principal flooding up to its own admission limits.
// Nothing is removed or normalized before comparing.
//
// Tick budgets are large enough that no job is ever deferred: deferral is congestion,
// which profile §12 allows to be visible, and is not what these worlds differ in.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorldView } from '@mw/engine';
import { WorldReader, openReader } from '@mw/store-sqlite';
import { G1_PARAMS, k1, k2, mw, ok, onCleanup, rowsOf, transferCommand } from './helpers.ts';

const shared = mkdtempSync(join(tmpdir(), 'mw-ac14-'));
const X1 = join(shared, 'x1');
const X2 = join(shared, 'x2');
const files = join(shared, 'files');
let file: (name: string, body: string) => string;

/** Head fields and internal ids: none of them may appear in an answer to a principal (profile v2 §8.3, §6.4). */
const HIDDEN_FIELDS = ['commitNo', 'lastAccept', 'lastDelta', 'enqueueSeq', 'stateRoot', 'controlRoot', 'logHead', 'acceptSeq', 'orderId', 'jobId', 'deltaSeq', 'deltaSeqs'];

function expectNoHiddenField(stdout: string, what: string): void {
  for (const f of HIDDEN_FIELDS) expect(stdout, `${what}: ${f}`).not.toContain(`"${f}"`);
}

// what only world X2 has
const SEED_2 = '7'.repeat(64);
const PARAMS_2 = {
  ...G1_PARAMS,
  width: '4',
  height: '3', // more, and different, terrain that pA never observes
  balances: { A: '10', B: '500', G: '77' },
  principals: { pA: ['A'], pB: ['B'], pZ: ['G'] },
};
const KB = transferCommand('kb', 'B', 'G', 40, 9); // pB's own business in X2, BEFORE pA's commands

/** pA's submit answers in X1 and X2, in order. */
const submitted: { x1: string[]; x2: string[] } = { x1: [], x2: [] };

beforeAll(async () => {
  mkdirSync(files, { recursive: true });
  file = (name, body) => {
    const path = join(files, `${name}.json`);
    writeFileSync(path, body);
    return path;
  };
  await ok('init', '--fixture', 'G1', '--dir', X1, '--world-id', 'w-one', '--lineage-id', 'l-one');
  await ok('init', '--dir', X2, '--seed', SEED_2, '--params', file('params2', JSON.stringify(PARAMS_2)), '--world-id', 'w-two', '--lineage-id', 'l-two');
  // only in X2: another principal acts first, so every world-wide sequence number of pA's units is shifted there
  await ok('submit', '--dir', X2, '--as', 'pB', '--file', file('kb', KB));
  for (const [key, body] of [['k1', k1()], ['k2', k2()]] as const) {
    for (const [dir, out] of [[X1, submitted.x1], [X2, submitted.x2]] as const) {
      const r = await mw('submit', '--dir', dir, '--as', 'pA', '--file', file(key, body));
      expect(r.exit).toBe(0);
      out.push(r.stdout);
    }
  }
  for (const dir of [X1, X2]) await ok('step', '--dir', dir, '--count', '6');
}, 120_000);

afterAll(() => {
  rmSync(shared, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

/** The same command against both worlds: stdout bytes and exit values. */
async function both(...args: string[]): Promise<{ one: { stdout: string; exit: number }; two: { stdout: string; exit: number } }> {
  const withDir = (dir: string): string[] => {
    const [command, ...rest] = args;
    return [command!, '--dir', dir, ...rest];
  };
  const [one, two] = await Promise.all([mw(...withDir(X1)), mw(...withDir(X2))]);
  return { one: { stdout: one.stdout, exit: one.exit }, two: { stdout: two.stdout, exit: two.exit } };
}

describe('AC-14: two worlds that differ only in what pA may not see', () => {
  it('the worlds really are different underneath, and pB acted before pA in X2', async () => {
    const [d1, d2] = await Promise.all([ok('inspect', '--dir', X1), ok('inspect', '--dir', X2)]);
    expect(d1['head'].stateRoot).not.toBe(d2['head'].stateRoot);
    expect(d1['head'].controlRoot).not.toBe(d2['head'].controlRoot);
    expect(d1['manifest'].worldId).not.toBe(d2['manifest'].worldId);
    expect(rowsOf(d1 as never, 'cell').length).toBe(6);
    expect(rowsOf(d2 as never, 'cell').length).toBe(12);
    expect(rowsOf(d1 as never, 'order').length).toBe(2);
    expect(rowsOf(d2 as never, 'order').length).toBe(3); // pB's order exists only in X2
    expect(rowsOf(d2 as never, 'balance').map((b) => b.qty)).toEqual(['5', '463', '119']); // A, B, G in X2
    // the world-wide sequence numbers of pA's units differ between the worlds (operator view only)
    const seqOf = (d: Record<string, any>): string[][] => rowsOf(d as never, 'inbox').filter((r) => r.principalId === 'pA').map((r) => [r.key, r.acceptSeq, r.principalSeq]);
    expect(seqOf(d1)).toEqual([['k1', '1', '1'], ['k2', '2', '2']]);
    expect(seqOf(d2)).toEqual([['k1', '2', '1'], ['k2', '3', '2']]);
  });

  it('pA\'s submit answers were byte-identical, although pB was accepted first in X2', () => {
    expect(submitted.x2).toEqual(submitted.x1);
    expect(submitted.x1.map((s) => JSON.parse(s) as Record<string, any>)).toMatchObject([
      { code: 'ACCEPTED', receipt: { key: 'k1', principalSeq: '1', eligibleTick: '1', status: 'accepted' } },
      { code: 'ACCEPTED', receipt: { key: 'k2', principalSeq: '2', eligibleTick: '1', status: 'accepted' } },
    ]);
    for (const s of submitted.x1) expectNoHiddenField(s, 'submit');
  });

  it('observe, receipts and every refusal are byte-identical for pA', async () => {
    const queries: string[][] = [
      ['observe', '--as', 'pA'],
      ['observe', '--as', 'pA', '--actor', 'A'],
      ['receipt', '--as', 'pA', '--key', 'k1'],
      ['receipt', '--as', 'pA', '--key', 'k2'],
      // refusals
      ['observe', '--as', 'pA', '--actor', 'B'], // someone else's actor
      ['observe', '--as', 'pA', '--actor', 'G'], // funded differently, and owned by pZ only in X2
      ['observe', '--as', 'pA', '--actor', 'Z'], // no such actor anywhere
      ['observe', '--as', 'pNobody'], // unknown principal
      ['receipt', '--as', 'pA', '--key', 'kb'], // pB's key: exists in X2 only
      ['receipt', '--as', 'pA', '--key', 'never-sent'],
      ['receipt', '--as', 'pNobody', '--key', 'k1'],
      ['observe', '--as', 'pA', '--world', 'w-elsewhere'],
      ['receipt', '--as', 'pA', '--key', 'k1', '--world', 'w-elsewhere'],
    ];
    for (const q of queries) {
      const r = await both(...q);
      expect(r.two, q.join(' ')).toEqual(r.one);
      expectNoHiddenField(r.one.stdout, q.join(' '));
    }
    // the answers are the expected ones, not just equal ones
    const seen = await both('observe', '--as', 'pA');
    expect(seen.one.exit).toBe(0);
    expect(JSON.parse(seen.one.stdout)).toMatchObject({
      code: 'OK',
      tick: '6',
      actors: [{ actorId: 'A', balances: [{ resource: 'grain', qty: '5' }] }],
      receipts: [
        { key: 'k1', principalSeq: '1', status: 'completed', deltaCount: '2' },
        { key: 'k2', principalSeq: '2', status: 'failed', reason: 'INSUFFICIENT', deltaCount: '0' },
      ],
    });
    for (const q of queries.slice(4)) {
      const r = await both(...q);
      expect(r.one, q.join(' ')).toEqual({ stdout: '{"code":"NOT_AVAILABLE","retryable":false}\n', exit: 2 });
    }
    // nothing of the other parties leaks into what pA is shown
    for (const text of [seen.one.stdout, seen.two.stdout]) {
      for (const secret of ['500', '463', '119', '77', 'pB', 'pZ', 'kb', 'w-one', 'w-two', 'l-one', 'l-two', SEED_2, 'rules']) {
        expect(text, secret).not.toContain(secret);
      }
    }
  });

  it('refused submissions are byte-identical too, and leave no trace', async () => {
    const before = await Promise.all([ok('inspect', '--dir', X1), ok('inspect', '--dir', X2)]);
    const attempts: [string, string][] = [
      ['cancel-foreign-key', '{"schema":"cancel-v2","key":"c1","targetKey":"kb"}'], // pB's command in X2, nothing in X1
      ['cancel-unknown-key', '{"schema":"cancel-v2","key":"c2","targetKey":"never-sent"}'],
      ['cancel-terminal', '{"schema":"cancel-v2","key":"c3","targetKey":"k1"}'], // pA's own, already completed
      ['command-foreign-actor', transferCommand('f1', 'B', 'A', 1, 99)], // B has 463 in X2 and 3 in X1; pA may not use B in either
      ['command-foreign-org', transferCommand('f2', 'G', 'A', 1, 99)],
      ['command-unknown-actor', transferCommand('f3', 'Z', 'A', 1, 99)],
    ];
    for (const [name, body] of attempts) {
      const r = await both('submit', '--as', 'pA', '--file', file(name, body));
      expect(r.two, name).toEqual(r.one);
      expect(r.one, name).toEqual({ stdout: '{"code":"NOT_AVAILABLE","retryable":false}\n', exit: 2 });
    }
    // a profile v1 cancel is an unknown schema (profile v2 §6.2): the same request error in both worlds
    const v1 = await both('submit', '--as', 'pA', '--file', file('cancel-v1', '{"schema":"cancel-v1","key":"c4","orderId":"o/3"}'));
    expect(v1.two).toEqual(v1.one);
    expect(v1.one.exit).toBe(2);
    expect(JSON.parse(v1.one.stdout)).toMatchObject({ code: 'INVALID_DECLARATION' });
    // an unknown principal gets the same answer as pA got for a foreign target
    const stranger = await both('submit', '--as', 'pNobody', '--file', file('s1', transferCommand('s1', 'A', 'B', 1, 99)));
    expect(stranger.two).toEqual(stranger.one);
    expect(stranger.one.stdout).toBe('{"code":"NOT_AVAILABLE","retryable":false}\n');
    const after = await Promise.all([ok('inspect', '--dir', X1), ok('inspect', '--dir', X2)]);
    expect(after.map((d) => d['head'])).toEqual(before.map((d) => d['head']));
  });
});

// ---------------------------------------------------------------------------
// Other principals' activity: quiet, first, flooding
// ---------------------------------------------------------------------------

/**
 * Three worlds with the same Parameters and seed. pA runs the same script of submits,
 * receipts and observes in each. In QUIET pB does nothing; in FIRST pB submits one command
 * before pA at every tick; in FLOOD pB fills its own per-principal limits at every tick
 * (commands until refused, then cancels of its own running commands until refused).
 * B is funded and pB's commands never touch A, so pA's own state is the same everywhere.
 */
const ACTIVITY_PARAMS = {
  ...G1_PARAMS,
  balances: { A: '100', B: '1000000', G: '0' },
  limits: { ...G1_PARAMS.limits, tickBudget: '100000', maxLiveOrdersPerPrincipal: '5', maxAdmissionsPerPrincipalPerTick: '3' },
};
const LIVE_LIMIT = 5;
const ADMISSION_LIMIT = 3;

type Mode = 'quiet' | 'first' | 'flood';
type Answer = { readonly args: string; readonly stdout: string; readonly exit: number };

/** pA's long-running command: one grain to G now, one more 30 ticks later. */
const longCommand = (key: string): string =>
  JSON.stringify({
    schema: 'command-v1',
    key,
    actor: 'A',
    expiresTick: '60',
    plan: [
      { after: '0', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
      { after: '30', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
    ],
  });
/** pB's command: stays running for 40 ticks, never touches A. */
const pbCommand = (key: string): string =>
  JSON.stringify({
    schema: 'command-v1',
    key,
    actor: 'B',
    expiresTick: '90',
    plan: [
      { after: '0', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
      { after: '40', ops: [{ kind: 'TRANSFER', to: 'G', resource: 'grain', qty: '1' }] },
    ],
  });
const cancel = (key: string, targetKey: string): string => JSON.stringify({ schema: 'cancel-v2', key, targetKey });

/** pA's script, phase by phase (one phase per tick; a step follows every phase). */
const PA_SCRIPT: readonly (readonly (readonly string[])[])[] = [
  [
    ['submit', 'k1', k1('20')],
    ['submit', 'k1', k1('20')], // re-send: DUPLICATE
    ['submit', 'k1-changed', k1('20').replace('"qty":"3"', '"qty":"4"')], // KEY_REUSED
    ['submit', 'c-foreign', cancel('c-foreign', 'b1')], // pB's first key in FIRST and FLOOD, nothing in QUIET
    ['submit', 'c-unknown', cancel('c-unknown', 'nope')],
    ['submit', 'f1', transferCommand('f1', 'B', 'A', 1, 50)], // pB's actor
    ['submit', 'bad', '{"schema":"command-v1"}'], // INVALID_DECLARATION
    ['submit', 'cancel-v1', '{"schema":"cancel-v1","key":"c0","orderId":"o/1"}'], // unknown schema in v2
    ['submit', 'k2', k2('20')],
    ['submit', 'l1', longCommand('l1')], // third admission for tick 1
    ['submit', 'l2', longCommand('l2')], // BUSY: pA's own admissions per tick
    ['receipt', 'k1'],
    ['observe'],
  ],
  [
    ['receipt', 'k1'],
    ['receipt', 'k2'],
    ['receipt', 'l1'],
    ['submit', 'l2', longCommand('l2')],
    ['submit', 'l3', longCommand('l3')],
    ['submit', 'l4', longCommand('l4')], // pA now runs k1, l1..l4: its live limit (5)
    ['submit', 'ck1-early', cancel('ck1-early', 'k1')], // BUSY: admissions for this tick used up (cancels count there)
    ['observe'],
  ],
  [
    ['submit', 'l5', longCommand('l5')], // BUSY: pA's own live-order limit
    ['submit', 'ck1', cancel('ck1', 'k1')], // a cancel is admitted at the live limit
    ['submit', 'ck1-again', cancel('ck1-again', 'k1')], // NOT_AVAILABLE: a cancel of k1 is already pending
    ['submit', 'ck2', cancel('ck2', 'k2')], // NOT_AVAILABLE: k2 is terminal
    ['submit', 'l5', longCommand('l5')], // still BUSY until the cancel ran
    ['receipt', 'ck1'],
    ['observe'],
  ],
  [
    ['receipt', 'ck1'],
    ['receipt', 'k1'],
    ['submit', 'l5', longCommand('l5')], // the cancel freed a slot
    ['submit', 'l5', longCommand('l5')], // DUPLICATE
    ['submit', 'ck1', cancel('ck1', 'k1')], // DUPLICATE of the processed cancel
    ['observe'],
  ],
  [['observe'], ['receipt', 'l5'], ['receipt', 'ck1-again'], ['receipt', 'never-sent'], ['observe', '--actor', 'B']],
];

type PbLog = { readonly codes: string[][]; readonly busyAtLive: number; readonly busyAtAdmissions: number };

describe('AC-14: other principals\' activity does not show in anything pA is told', () => {
  const base = mkdtempSync(join(tmpdir(), 'mw-ac14-activity-'));
  const answers = new Map<Mode, Answer[]>();
  const pbLog: { first: string[][]; flood: PbLog | null } = { first: [], flood: null };
  const metrics = new Map<Mode, Record<string, any>>();

  afterAll(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  beforeAll(async () => {
    const cmdDir = join(base, 'cmd');
    mkdirSync(cmdDir, { recursive: true });
    const cmd = (mode: Mode, name: string, body: string): string => {
      const path = join(cmdDir, `${mode}-${name}.json`);
      writeFileSync(path, body);
      return path;
    };
    const params = join(base, 'params.json');
    writeFileSync(params, JSON.stringify(ACTIVITY_PARAMS));

    const run = async (mode: Mode): Promise<void> => {
      const dir = join(base, mode);
      await ok('init', '--dir', dir, '--seed', '0'.repeat(64), '--params', params, '--world-id', `w-${mode}`);
      const out: Answer[] = [];
      let pbKey = 0;
      const pbLive: string[] = []; // pB's own running commands, oldest first (pB keeps its own books)
      const pbCodes: string[][] = [];
      let busyAtLive = 0;
      let busyAtAdmissions = 0;
      const pbSubmit = async (body: string, name: string): Promise<{ code: string; exit: number }> => {
        const r = await mw('submit', '--dir', dir, '--as', 'pB', '--file', cmd(mode, name, body));
        return { code: String(r.out['code']), exit: r.exit };
      };
      for (const [tick, phase] of PA_SCRIPT.entries()) {
        if (mode === 'first') {
          pbKey += 1;
          const r = await pbSubmit(pbCommand(`b${String(pbKey)}`), `b${String(pbKey)}`);
          pbLog.first.push([String(tick), r.code]);
        }
        if (mode === 'flood') {
          // commands until pB's own limits refuse one; when the refusal came from the live-order limit,
          // cancels of its own running commands (oldest first) until the admission limit refuses one too
          const codes: string[] = [];
          let admitted = 0;
          for (;;) {
            pbKey += 1;
            const key = `b${String(pbKey)}`;
            const r = await pbSubmit(pbCommand(key), key);
            codes.push(r.code);
            if (r.code !== 'ACCEPTED') break;
            admitted += 1;
            pbLive.push(key);
          }
          if (admitted < ADMISSION_LIMIT) {
            busyAtLive += 1;
            while (pbLive.length > 0) {
              const target = pbLive[0]!;
              const r = await pbSubmit(cancel(`x-${target}`, target), `x-${target}`);
              codes.push(`cancel:${r.code}`);
              if (r.code !== 'ACCEPTED') break;
              pbLive.shift();
              admitted += 1;
            }
          }
          if (codes.at(-1)?.endsWith('BUSY') === true && admitted === ADMISSION_LIMIT) busyAtAdmissions += 1;
          pbCodes.push(codes);
        }
        for (const step of phase) {
          const [op, ...rest] = step;
          let args: string[];
          if (op === 'submit') args = ['submit', '--dir', dir, '--as', 'pA', '--file', cmd(mode, `pa-${rest[0]!}-${String(tick)}`, rest[1]!)];
          else if (op === 'receipt') args = ['receipt', '--dir', dir, '--as', 'pA', '--key', rest[0]!];
          else args = ['observe', '--dir', dir, '--as', 'pA', ...rest];
          const r = await mw(...args);
          out.push({ args: op === 'observe' ? ['observe', ...rest].join(' ') : `${op!} ${rest[0]!}`, stdout: r.stdout, exit: r.exit });
        }
        await ok('step', '--dir', dir, '--count', '1');
      }
      answers.set(mode, out);
      metrics.set(mode, await ok('metrics', '--dir', dir));
      if (mode === 'flood') pbLog.flood = { codes: pbCodes, busyAtLive, busyAtAdmissions };
    };
    await Promise.all((['quiet', 'first', 'flood'] as const).map(run));
  }, 300_000);

  it('pB really was active: first before pA at every tick, and at its own limits at every tick', () => {
    expect(pbLog.first.every(([, code]) => code === 'ACCEPTED')).toBe(true);
    const flood = pbLog.flood!;
    expect(flood.codes.length).toBe(PA_SCRIPT.length);
    for (const codes of flood.codes) {
      expect(codes.filter((c) => c === 'ACCEPTED' || c === 'cancel:ACCEPTED').length, codes.join(',')).toBe(ADMISSION_LIMIT);
      expect(codes.at(-1), codes.join(',')).toMatch(/^(cancel:)?BUSY$/);
    }
    expect(flood.busyAtLive).toBeGreaterThan(0); // pB reached its live-order limit and freed slots with cancels
    expect(flood.busyAtAdmissions).toBe(PA_SCRIPT.length); // and ended every tick refused at its admission limit
    expect(flood.codes.flat()).toContain('cancel:ACCEPTED');
    const [quiet, first, flooded] = (['quiet', 'first', 'flood'] as const).map((m) => metrics.get(m)!);
    expect(Number(flooded!['head'].lastAccept)).toBeGreaterThan(Number(first!['head'].lastAccept));
    expect(Number(first!['head'].lastAccept)).toBeGreaterThan(Number(quiet!['head'].lastAccept));
    // no job was ever held back by the tick budget: what differs is activity, not congestion
    for (const m of [quiet, first, flooded]) expect(m!['ticks'].maxDeferred).toBe('0');
  });

  it('every answer to pA is byte-identical in the three worlds (submit, receipt, observe and every refusal)', () => {
    const quiet = answers.get('quiet')!;
    expect(quiet.length).toBe(PA_SCRIPT.flat().length);
    for (const mode of ['first', 'flood'] as const) {
      const other = answers.get(mode)!;
      expect(other.length).toBe(quiet.length);
      other.forEach((a, i) => {
        expect(a, `${mode}: answer ${String(i)} (${quiet[i]!.args})`).toEqual(quiet[i]);
      });
    }
    for (const a of quiet) expectNoHiddenField(a.stdout, a.args);
  });

  it('and they are the answers the per-principal rules call for', () => {
    const quiet = answers.get('quiet')!;
    const summary = quiet.map((a) => {
      const out = JSON.parse(a.stdout) as Record<string, any>;
      return `${a.args} → ${String(a.exit)} ${String(out['code'])}${out['retryAfterTick'] === undefined ? '' : `@${String(out['retryAfterTick'])}`}`;
    });
    expect(summary).toEqual([
      // tick 0
      'submit k1 → 0 ACCEPTED',
      'submit k1 → 0 DUPLICATE',
      'submit k1-changed → 2 KEY_REUSED',
      'submit c-foreign → 2 NOT_AVAILABLE',
      'submit c-unknown → 2 NOT_AVAILABLE',
      'submit f1 → 2 NOT_AVAILABLE',
      'submit bad → 2 INVALID_DECLARATION',
      'submit cancel-v1 → 2 INVALID_DECLARATION',
      'submit k2 → 0 ACCEPTED',
      'submit l1 → 0 ACCEPTED',
      'submit l2 → 3 BUSY@1',
      'receipt k1 → 0 OK',
      'observe → 0 OK',
      // tick 1
      'receipt k1 → 0 OK',
      'receipt k2 → 0 OK',
      'receipt l1 → 0 OK',
      'submit l2 → 0 ACCEPTED',
      'submit l3 → 0 ACCEPTED',
      'submit l4 → 0 ACCEPTED',
      'submit ck1-early → 3 BUSY@2',
      'observe → 0 OK',
      // tick 2
      'submit l5 → 3 BUSY@3',
      'submit ck1 → 0 ACCEPTED',
      'submit ck1-again → 2 NOT_AVAILABLE',
      'submit ck2 → 2 NOT_AVAILABLE',
      'submit l5 → 3 BUSY@3',
      'receipt ck1 → 0 OK',
      'observe → 0 OK',
      // tick 3
      'receipt ck1 → 0 OK',
      'receipt k1 → 0 OK',
      'submit l5 → 0 ACCEPTED',
      'submit l5 → 0 DUPLICATE',
      'submit ck1 → 0 DUPLICATE',
      'observe → 0 OK',
      // tick 4
      'observe → 0 OK',
      'receipt l5 → 0 OK',
      'receipt ck1-again → 2 NOT_AVAILABLE',
      'receipt never-sent → 2 NOT_AVAILABLE',
      'observe --actor B → 2 NOT_AVAILABLE',
    ]);
    const final = JSON.parse(quiet[34]!.stdout) as Record<string, any>;
    expect(final).toMatchObject({ code: 'OK', tick: '4' });
    expect(final['receipts'].map((r: Record<string, any>) => [r.key, r.principalSeq, r.status, r.outcome])).toEqual([
      ['k1', '1', 'cancelled', null],
      ['k2', '2', 'completed', null],
      ['l1', '3', 'waiting', null],
      ['l2', '4', 'waiting', null],
      ['l3', '5', 'waiting', null],
      ['l4', '6', 'waiting', null],
      ['ck1', '7', 'completed', 'cancelled'],
      ['l5', '8', 'waiting', null],
    ]);
    expect(LIVE_LIMIT).toBe(Number(ACTIVITY_PARAMS.limits.maxLiveOrdersPerPrincipal));
  });
});

describe('AC-14: the read side has no way to write', () => {
  it('the projection and reader APIs expose no mutating entry, and the reader connection refuses writes', async () => {
    const methods = (proto: object): string[] => Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor').sort();
    expect(methods(WorldView.prototype)).toEqual(['close', 'head', 'inspect', 'manifest', 'observe', 'reader', 'receipt']);
    expect(methods(WorldReader.prototype)).toEqual([
      'assertOpen',
      'backup',
      'close',
      'dump',
      'integrity',
      'isOpen',
      'loadState',
      'readCommits',
      'readHead',
      'readManifest',
      'readMeta',
      'readOpsTicks',
      'withReadSnapshot',
    ]);
    for (const forbidden of ['commit', 'accept', 'submit', 'tick', 'step', 'appendOpsTick', 'flushOps', 'checkpoint', 'adoptDecision', 'switchRules']) {
      expect(forbidden in WorldView.prototype, forbidden).toBe(false);
      expect(forbidden in WorldReader.prototype, forbidden).toBe(false);
    }
    // even with raw SQL in hand, a reader's connection is read-only
    const reader = openReader(X1);
    onCleanup(() => reader.close());
    const head = reader.readHead();
    expect(() => reader.withReadSnapshot((v) => v.stmt('UPDATE head SET tick = tick + 1').run())).toThrow(/readonly|read-only|query_only/i);
    expect(() => reader.withReadSnapshot((v) => v.stmt('DELETE FROM "row"').run())).toThrow(/readonly|read-only|query_only/i);
    expect(reader.readHead()).toEqual(head);
    // the read-only commands leave the world byte-for-byte where it was
    const before = await ok('inspect', '--dir', X1);
    await ok('observe', '--dir', X1, '--as', 'pA');
    await ok('metrics', '--dir', X1);
    await ok('verify', '--dir', X1);
    expect(await ok('inspect', '--dir', X1)).toEqual(before);
  });
});
