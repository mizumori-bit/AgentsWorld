// Child process for the restore tests:
//   restore-child <archiveDir> <intoDir> [killAfterCommits]
// Restores the archive into <intoDir> and prints one JSON line: {"ok":true,...} or {"ok":false,"name","code"}.
// With killAfterCommits = k, the process kills itself right after the k-th write
// transaction committed by the restore (wherever the restore is building its database).
import { writeSync } from 'node:fs';
import { betterSqlite3Driver, hardKill, restoreArchive } from '../../src/index.ts';
import type { SqlConnection, SqlDriver, SqlOpenOptions } from '../../src/index.ts';

function say(line: string): void {
  writeSync(1, `${line}\n`);
}

const [archiveDir, intoDir, killArg] = process.argv.slice(2);
if (archiveDir === undefined || intoDir === undefined) throw new Error('usage: restore-child <archiveDir> <intoDir> [killAfterCommits]');
const killAfter = killArg === undefined ? null : Number(killArg);

let commits = 0;
const driver: SqlDriver = {
  name: betterSqlite3Driver.name,
  errorCode: (e) => betterSqlite3Driver.errorCode(e),
  open(path: string, options: SqlOpenOptions): SqlConnection {
    const conn = betterSqlite3Driver.open(path, options);
    if (killAfter === null || options.readOnly) return conn;
    return new Proxy(conn, {
      get(target, prop) {
        if (prop === 'commit') {
          return () => {
            target.commit();
            commits += 1;
            if (commits === killAfter) hardKill(`restore-child: killed after write commit ${String(commits)}`);
          };
        }
        const value: unknown = Reflect.get(target, prop); // getters run on the real connection (private fields)
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  },
};

try {
  const result = restoreArchive(archiveDir, intoDir, { driver });
  say(JSON.stringify({ ok: true, path: result.path, commits: result.commits }));
} catch (e) {
  const err = e as { name?: string; code?: string; message?: string };
  say(JSON.stringify({ ok: false, name: err.name ?? null, code: err.code ?? null, message: err.message ?? String(e) }));
}
