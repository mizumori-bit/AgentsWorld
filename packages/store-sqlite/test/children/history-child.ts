// Child process of large-history.test.ts: run ONE phase on a large history and
// report its own peak resident set size, so that each phase is measured alone.
//   history-child archive <worldDir> <archiveDir>
//   history-child verify  <archiveDir>
//   history-child restore <archiveDir> <intoDir>
//   history-child verify-db <worldDir>
// Prints one JSON line: {"phase","ok","detail","ms","maxRssMB"}.
import { writeSync } from 'node:fs';
import { defaultRegistry } from '@mw/core';
import { verify } from '@mw/verify';
import { SqliteHistory, openArchive, openReader, restoreArchive, writeArchive } from '../../src/index.ts';

const [phase, a, b] = process.argv.slice(2);
const t0 = Date.now();
let ok = false;
let detail: string;
try {
  if (phase === 'archive' && a !== undefined && b !== undefined) {
    detail = writeArchive(a, b).manifest.lastCommitNo;
    ok = true;
  } else if (phase === 'verify' && a !== undefined) {
    const result = verify(openArchive(a).history, defaultRegistry());
    detail = `${result.code} ${result.verifiedCommits}`;
    ok = result.ok;
  } else if (phase === 'restore' && a !== undefined && b !== undefined) {
    detail = restoreArchive(a, b).head.commitNo;
    ok = true;
  } else if (phase === 'verify-db' && a !== undefined) {
    const reader = openReader(a);
    const result = reader.withReadSnapshot((view) => verify(new SqliteHistory(view), defaultRegistry()));
    reader.close();
    detail = `${result.code} ${result.verifiedCommits}`;
    ok = result.ok;
  } else {
    throw new Error(`usage: history-child archive|verify|restore|verify-db ...`);
  }
} catch (e) {
  detail = e instanceof Error ? `${e.name}: ${e.message.slice(0, 300)}` : String(e);
}
const maxRssMB = Math.round(process.resourceUsage().maxRSS / 1024);
writeSync(1, `${JSON.stringify({ phase, ok, detail, ms: Date.now() - t0, maxRssMB })}\n`);
