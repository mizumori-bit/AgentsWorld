// Phase 2 M3a: the participant's thin client `mw muse call`, and the operator's trial kit
// (apps/mw/bench/muse-trial.ts start / report / stop) that puts Muses into a fresh G2 world.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { SLOW_TEST_TIMEOUT_MS, eventually, mw, ok, onCleanup, tempDir } from './helpers.ts';

const TRIAL = fileURLToPath(new URL('../../apps/mw/bench/muse-trial.ts', import.meta.url));

function trial(...args: string[]): Promise<{ exit: number; out: Record<string, any>; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--import', 'tsx', TRIAL, ...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== 'number') {
        reject(new Error(`muse-trial ${args.join(' ')}: ${error.message}\n${stderr}`));
        return;
      }
      try {
        resolve({ exit: error === null ? 0 : (error.code as number), out: JSON.parse(stdout) as Record<string, any>, stderr });
      } catch (e) {
        reject(new Error(`muse-trial ${args.join(' ')} printed no JSON: ${stdout}\n${stderr}`, { cause: e }));
      }
    });
  });
}

describe('a trial: two Muses through `mw muse call`', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('start → call (token file, args file, exit codes, --save-token) → report → stop', async () => {
    const dir = join(tempDir('mw-trial-'), 'trial');
    const started = await trial('start', '--dir', dir, '--muses', 'ana@s/0,ben@s/0', '--interval-ms', '50');
    onCleanup(async () => {
      await trial('stop', '--dir', dir).catch(() => undefined);
    });
    expect(started.exit, started.stderr).toBe(0);
    expect(started.out).toMatchObject({ code: 'OK', intervalMs: 50, seed: 'fixture', muses: [{ name: 'ana', body: 'm/1' }, { name: 'ben', body: 'm/2' }] });
    const url = started.out['url'] as string;
    const [ana, ben] = started.out['muses'] as { tokenFile: string }[];
    // the token is only in its file: never printed
    const anaToken = readFileSync(ana!.tokenFile, 'utf8').trim();
    expect(JSON.stringify(started.out)).not.toContain(anaToken);
    const record = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8')) as Record<string, any>;
    expect(record['muses'].map((m: any) => m.principal)).toEqual([expect.stringMatching(/^pm-/), expect.stringMatching(/^pm-/)]);

    // the thin client: the answer is the tool's canonical JSON, the exit value its class
    const self = await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'get_self');
    expect(self.exit).toBe(0);
    expect(self.out).toMatchObject({ code: 'OK', self: { actorId: 'm/1', home: 's/0' } });
    expect(self.stdout).toBe(`${canonicalize(self.out)}\n`);
    expect((await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'say', '{"key":"hi","text":"ben, are you there?"}')).out['code']).toBe('ACCEPTED');
    const again = await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'say', '{"key":"hi","text":"ben, are you there?"}');
    expect(again).toMatchObject({ exit: 0, out: { code: 'DUPLICATE' } });
    const argsFile = join(dir, 'poll.json');
    writeFileSync(argsFile, '{"max":"50"}');
    const heard = await eventually(async () => {
      const r = await mw('muse', 'call', '--url', url, '--token-file', ben!.tokenFile, 'poll', '--args-file', argsFile);
      const item = (r.out['items'] as any[]).find((i) => i.kind === 'heard');
      if (item === undefined) throw new Error('not yet');
      return item;
    }, 60_000, 200);
    expect(Buffer.from(heard.textB64, 'base64').toString('utf8')).toBe('ben, are you there?');
    expect(heard.speaker).toBe('m/1');
    // refused (exit 2), try again later (exit 3), malformed (exit 2)
    expect(await mw('muse', 'call', '--url', url, '--token', 'mwt_forged', 'observe')).toMatchObject({ exit: 2, out: { code: 'UNAUTHORIZED' } });
    expect(await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'poll', '{"max":"0"}')).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION' } });
    expect(await mw('muse', 'call', '--url', 'http://127.0.0.1:9/mcp', '--token', 'x', 'get_self')).toMatchObject({ exit: 3, out: { code: 'UNAVAILABLE', retryable: true } });
    expect(await mw('muse', 'call', '--url', url, 'get_self')).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION' } }); // no token
    expect(await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'poll', '[1]')).toMatchObject({ exit: 2 });

    // register with --save-token: the token goes to a new file, not to the screen; an existing file is refused before the code is spent
    const invited = await ok('muse', 'invite', '--dir', join(dir, 'world'), '--principal', 'pA');
    const taken = join(dir, 'taken.token');
    writeFileSync(taken, 'something\n');
    expect(await mw('muse', 'call', '--url', url, 'register', JSON.stringify({ code: invited['registrationCode'] }), '--save-token', taken)).toMatchObject({ exit: 2 });
    const saved = join(dir, 'tokens', 'pa.token');
    const reg = await mw('muse', 'call', '--url', url, 'register', JSON.stringify({ code: invited['registrationCode'] }), '--save-token', saved);
    expect(reg).toMatchObject({ exit: 0, out: { code: 'OK', tokenFile: saved } });
    expect(reg.stdout).not.toMatch(/mwt_/);
    expect(existsSync(saved)).toBe(true);
    expect((await mw('muse', 'call', '--url', url, '--token-file', saved, 'get_self')).out).toMatchObject({ code: 'OK', self: { actorId: 'n/0/0' } });

    // ana lends ben her body (a grant, phase3-rules-m1): the offer names the contract; ben accepts it
    const offerFile = join(dir, 'offer.json');
    const T = Number((await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'get_self')).out['tick']);
    writeFileSync(offerFile, JSON.stringify({ key: 'lend', parties: ['m/1', 'm/2'], acceptBy: String(T + 1000), allowGrant: true, terms: [{ kind: 'grant', from: 'm/1', to: 'm/2', ops: ['cancel', 'command'], after: '0', until: '50000' }] }));
    const offered = await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'offer_contract', '--args-file', offerFile);
    expect(offered).toMatchObject({ exit: 0, out: { code: 'ACCEPTED', contract: expect.stringMatching(/^c\//) } });
    const cid = offered.out['contract'] as string;
    expect((await mw('muse', 'call', '--url', url, '--token-file', ben!.tokenFile, 'accept_contract', JSON.stringify({ key: 'take', contract: cid }))).out).toMatchObject({ code: 'ACCEPTED' });

    // ana founds a workshop (phase3-rules-m2)
    const orgFile = join(dir, 'org.json');
    writeFileSync(orgFile, JSON.stringify({ key: 'shop', name: 'Ana & Co', charter: { decision: 'majority', votingTicks: '100' } }));
    const founded = await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'found_org', '--args-file', orgFile);
    expect(founded).toMatchObject({ exit: 0, out: { code: 'ACCEPTED', org: expect.stringMatching(/^g\//) } });

    // ben sets a routine that cannot work (a site he does not stand on): it stops FAILING after two runs
    const routineFile = join(dir, 'routine.json');
    writeFileSync(routineFile, JSON.stringify({ key: 'r1', routine: { plan: [{ after: '0', ops: [{ kind: 'WORK', site: '0,0' }] }], maxRuns: '10', untilTick: '100000', stopIfHungerAtLeast: '50', everyTicks: '5', stopAfterFailures: '2' } }));
    expect((await mw('muse', 'call', '--url', url, '--token-file', ben!.tokenFile, 'set_routine', '--args-file', routineFile)).out).toMatchObject({ code: 'ACCEPTED', receipt: { status: 'applied' } });

    // the operator's report
    const report = await eventually(async () => {
      const r = await trial('report', '--dir', dir);
      if ((r.out['muses'][1].routineStops as unknown[]).length === 0 || r.out['muses'][0].contracts[0]?.status !== 'active' || r.out['muses'][0].orgs[0]?.status !== 'active') throw new Error('not yet');
      return r;
    }, 60_000, 500);
    expect(report.exit, report.stderr).toBe(0);
    expect(report.out).toMatchObject({ code: 'OK', running: true, seed: 'fixture', verify: { code: 'VERIFIED', ok: true, storedState: 'matches' } });
    expect(report.out['lawsAndGrades']).toBeUndefined(); // only with --laws
    const [ra, rb] = report.out['muses'] as any[];
    expect(ra).toMatchObject({ name: 'ana', body: 'm/1', experience: { byKind: { born: 1 } }, orders: { theirs: { completed: 1 } }, holds: { coin: '0' }, fatigue: '0', readyTick: expect.stringMatching(/^\d+$/), routine: null });
    expect(rb).toMatchObject({
      name: 'ben',
      body: 'm/2',
      heard: [{ from: 'm/1', text: 'ben, are you there?' }],
      orders: { routine: { 'failed:NOT_AVAILABLE': 2 } },
      routine: null,
      routineStops: [{ reason: 'FAILING', runs: '2' }],
    });
    // the contract and the delegation it made, from both sides
    expect(ra.contracts).toMatchObject([{ contract: cid, status: 'active', proposer: 'ana', parties: ['ana', 'ben'], terms: [{ kind: 'grant', state: 'granted' }], escrow: {} }]);
    expect(rb.contracts).toMatchObject([{ contract: cid, status: 'active' }]);
    expect(ra.orgs).toEqual([{ org: founded.out['org'], name: 'Ana & Co', status: 'active', role: 'head', charter: { decision: 'majority', votingTicks: '100' }, members: ['ana'], treasury: {}, wages: [], openProposals: 0 }]);
    expect(rb.orgs).toEqual([]);
    // research (phase3-rules-m3): nobody studied anything yet
    expect(ra.research).toEqual({
      assays: 0,
      experiments: { total: 0, byOutcome: {}, byMethodAndPlace: {} },
      findings: 0,
      proposals: { total: 0, byStatus: {}, rejectedFor: {} },
      applies: {},
      made: [],
      knows: { total: 0, byVia: {}, defs: [] },
      teach: [],
    });
    expect(ra.delegations).toEqual({ given: [{ to: 'ben', ops: ['cancel', 'command'], untilTick: expect.stringMatching(/^\d+$/), contract: cid }], received: [] });
    expect(rb.delegations).toEqual({ given: [], received: [{ body: 'ana', ops: ['cancel', 'command'], untilTick: expect.stringMatching(/^\d+$/), contract: cid }] });

    // stop, and stop again
    expect((await trial('stop', '--dir', dir)).out).toMatchObject({ code: 'OK', stopped: true });
    expect((await trial('stop', '--dir', dir)).out).toMatchObject({ code: 'OK', stopped: false });
    expect(await mw('muse', 'call', '--url', url, '--token-file', ana!.tokenFile, 'get_self')).toMatchObject({ exit: 3, out: { code: 'UNAVAILABLE' } });
    // the report still works on the stopped world, and it still verifies
    expect((await trial('report', '--dir', dir)).out).toMatchObject({ running: false, verify: { ok: true } });
  });
});

describe('a trial in a world of a random seed (phase3-rules-m3 §4.3, §16)', { timeout: SLOW_TEST_TIMEOUT_MS }, () => {
  it('the seed is printed nowhere and given to no Muse: only the operator\'s record keeps it; the report shows the laws only when asked', async () => {
    const dir = join(tempDir('mw-trial-'), 'trial');
    const started = await trial('start', '--dir', dir, '--muses', 'ana@s/0', '--seed', 'random', '--interval-ms', '50');
    onCleanup(async () => {
      await trial('stop', '--dir', dir).catch(() => undefined);
    });
    expect(started.exit, started.stderr).toBe(0);
    expect(started.out).toMatchObject({ code: 'OK', seed: 'random', muses: [{ name: 'ana', body: 'm/1' }] });
    const record = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8')) as { seed: { source: string; value: string } };
    expect(record.seed).toEqual({ source: 'random', value: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const fixture = readFileSync(new URL('../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
    expect(record.seed.value).not.toBe(fixture);
    const seed = record.seed.value;
    expect(JSON.stringify(started.out) + started.stderr).not.toContain(seed);
    expect(readFileSync(join(dir, 'serve.log'), 'utf8')).not.toContain(seed);
    const ana = (started.out['muses'] as { tokenFile: string }[])[0]!;
    expect(readFileSync(ana.tokenFile, 'utf8')).not.toContain(seed);
    // what the Muse can ask: nothing names the seed (nor a law, nor a grade)
    for (const [tool, args] of [['get_self', '{}'], ['observe', '{"map":true}'], ['rules', '{"topic":"research"}'], ['rules', '{"topic":"overview"}'], ['get_research', '{}']] as const) {
      const r = await mw('muse', 'call', '--url', started.out['url'] as string, '--token-file', ana.tokenFile, tool, args);
      expect(r.exit, `${tool}: ${r.stdout}`).toBe(0);
      expect(r.stdout).not.toContain(seed);
      expect(r.stdout).not.toMatch(/"(grade|minGrade|law|laws)"/);
    }
    const report = await trial('report', '--dir', dir);
    expect(report.out).toMatchObject({ code: 'OK', seed: 'random' });
    expect(JSON.stringify(report.out)).not.toContain(seed);
    expect(report.out['lawsAndGrades']).toBeUndefined();
    const withLaws = await trial('report', '--dir', dir, '--laws');
    expect(withLaws.out['lawsAndGrades']).toMatchObject({ laws: expect.any(Array), grades: expect.any(Object) });
    expect((await trial('stop', '--dir', dir)).out).toMatchObject({ code: 'OK', stopped: true });
  });
});
