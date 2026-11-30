// Child process for the writer-lock tests: acquire the writer lock of <dir> and
// drop every reference to it. The lock must stay held anyway (lock.ts pins held
// locks; an unpinned handle is finalized by the garbage collector and the OS lock is lost).
import { writeSync } from 'node:fs';
import { WriterLock, betterSqlite3Driver } from '../../src/index.ts';

const dir = process.argv[2];
if (dir === undefined) throw new Error('usage: leak-lock <dir>');

(() => {
  WriterLock.acquire(dir, betterSqlite3Driver);
})();
writeSync(1, 'ready\n');

// churn the heap so that young-generation collections keep happening
const junk: unknown[] = [];
setInterval(() => {
  for (let i = 0; i < 20_000; i++) junk.push({ i, s: 'x' + String(i) });
  junk.length = 0;
}, 10);
