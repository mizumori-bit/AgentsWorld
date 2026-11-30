// Fault injection for the crash tests (architecture §4.1, AC-09).
import { writeSync } from 'node:fs';
import { StoreError } from './errors.ts';

/**
 * Named points inside one commit transaction, in order:
 *
 *   BEGIN IMMEDIATE → rows → [after-rows] → deltas → [after-deltas]
 *   → commit_log → [after-commit-log] → head → [after-head] → [before-commit]
 *   → COMMIT → [after-commit] → return to the caller
 */
export const FAULT_POINTS = [
  'after-rows',
  'after-deltas',
  'after-commit-log',
  'after-head',
  'before-commit',
  'after-commit',
] as const;

export type FaultPoint = (typeof FAULT_POINTS)[number];

/**
 * Called at every fault point of every commit. A hook may kill the process
 * (crash tests) or throw (simulated I/O failure; the commit is then rolled back
 * and reported as COMMIT_FAILED — or, at `after-commit`, as an unconfirmed commit).
 */
export type FaultHook = (point: FaultPoint, commitNo: bigint) => void;

/**
 * Terminate this process immediately: no exit handlers, no finalizers, no
 * flushing of JS-side buffers. SIGKILL maps to TerminateProcess on Windows.
 */
export function hardKill(note: string): never {
  try {
    writeSync(2, `MW_FAULT ${note}\n`);
  } catch {
    // stderr may be closed; the kill matters, the note does not
  }
  process.kill(process.pid, 'SIGKILL');
  // Not reached where SIGKILL is delivered synchronously. abort() does not run exit handlers either.
  process.abort();
}

/**
 * Parse an `MW_FAULT` specification:
 *
 *   <point>            kill at the first commit that reaches the point
 *   <point>@<commitNo> kill when the commit with that commitNo reaches the point
 *
 * e.g. `MW_FAULT=after-head@3`. Returns undefined when the variable is unset or empty.
 */
export function parseFaultSpec(spec: string | undefined): { point: FaultPoint; commitNo: bigint | null } | undefined {
  if (spec === undefined || spec === '') return undefined;
  const m = /^([a-z-]+)(?:@(0|[1-9][0-9]*))?$/.exec(spec);
  const point = FAULT_POINTS.find((p) => p === m?.[1]);
  if (m === null || point === undefined) {
    throw new StoreError('BAD_FAULT_SPEC', `MW_FAULT must be <point>[@<commitNo>] with point one of ${FAULT_POINTS.join(', ')}`);
  }
  return { point, commitNo: m[2] === undefined ? null : BigInt(m[2]) };
}

/** The hard-kill hook selected by the MW_FAULT environment variable, if any. */
export function faultHookFromEnv(env: { readonly [name: string]: string | undefined } = process.env): FaultHook | undefined {
  const spec = parseFaultSpec(env['MW_FAULT']);
  if (spec === undefined) return undefined;
  return (point, commitNo) => {
    if (point === spec.point && (spec.commitNo === null || spec.commitNo === commitNo)) {
      hardKill(`${point}@${commitNo.toString()}`);
    }
  };
}
