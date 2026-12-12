// `mw muse call` resolves relative --args-file, --token-file and --save-token against the caller's
// directory: INIT_CWD when npm set it (npm runs scripts from the package root), otherwise the
// process's working directory (phase2-trial-1 §3.2).
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from './helpers.ts';

const MW_BIN = fileURLToPath(new URL('../../apps/mw/bin/mw.mjs', import.meta.url));
const NOBODY = 'http://127.0.0.1:9/mcp'; // nothing listens: a call that got as far as the network answers UNAVAILABLE (exit 3)

function call(args: string[], options: { cwd: string; initCwd?: string }): Promise<{ exit: number; out: Record<string, any> }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['INIT_CWD'];
  delete env['MW_FAULT'];
  if (options.initCwd !== undefined) env['INIT_CWD'] = options.initCwd;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [MW_BIN, 'muse', 'call', ...args], { cwd: options.cwd, env, windowsHide: true }, (error, stdout) => {
      if (error !== null && typeof error.code !== 'number') {
        reject(new Error('mw muse call did not run', { cause: error }));
        return;
      }
      resolve({ exit: error === null ? 0 : (error.code as number), out: JSON.parse(stdout) as Record<string, any> });
    });
  });
}

/** A caller's directory with a token and an arguments file under muse/, and another directory. (Temp directories go after each test.) */
function dirs(): { caller: string; elsewhere: string } {
  const caller = tempDir('mw-caller-');
  const elsewhere = tempDir('mw-elsewhere-');
  mkdirSync(join(caller, 'muse'), { recursive: true });
  writeFileSync(join(caller, 'muse', 'my.token'), 'mwt_abc\n');
  writeFileSync(join(caller, 'muse', 'poll.json'), '{"max":"5"}');
  return { caller, elsewhere };
}

describe('mw muse call: relative paths are the caller\'s', () => {
  it('INIT_CWD set (npm run): resolved there, not in the working directory', async () => {
    const { caller, elsewhere } = dirs();
    const r = await call(['--url', NOBODY, '--token-file', 'muse/my.token', 'poll', '--args-file', 'muse/poll.json'], { cwd: elsewhere, initCwd: caller });
    expect(r).toMatchObject({ exit: 3, out: { code: 'UNAVAILABLE' } }); // both files were found: the call reached the network
  });

  it('no INIT_CWD: resolved in the working directory', async () => {
    const { caller, elsewhere } = dirs();
    expect(await call(['--url', NOBODY, '--token-file', 'muse/my.token', 'poll', '--args-file', 'muse/poll.json'], { cwd: caller })).toMatchObject({ exit: 3 });
    const missing = await call(['--url', NOBODY, '--token-file', 'muse/my.token', 'get_self'], { cwd: elsewhere });
    expect(missing).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION', detail: expect.stringContaining(join(elsewhere, 'muse', 'my.token')) } });
  });

  it('--save-token too: an existing file is refused where the caller sees it', async () => {
    const { caller, elsewhere } = dirs();
    writeFileSync(join(caller, 'muse', 'taken.token'), 'x\n');
    const r = await call(['--url', NOBODY, 'register', '{"code":"mwc_x"}', '--save-token', 'muse/taken.token'], { cwd: elsewhere, initCwd: caller });
    expect(r).toMatchObject({ exit: 2, out: { code: 'INVALID_DECLARATION', detail: expect.stringContaining('exists already') } });
    // a new name: the code goes to the (absent) gateway, nothing is written
    const fresh = await call(['--url', NOBODY, 'register', '{"code":"mwc_x"}', '--save-token', 'muse/new.token'], { cwd: elsewhere, initCwd: caller });
    expect(fresh).toMatchObject({ exit: 3, out: { code: 'UNAVAILABLE' } });
    expect(existsSync(join(caller, 'muse', 'new.token'))).toBe(false);
    expect(existsSync(join(elsewhere, 'muse', 'new.token'))).toBe(false);
  });
});
