// Verify re-runs the research ops (phase3-rules-m3 §6), the research phase (§8.2) and the acceptance of invent-v1 and
// forget-v1 (§8.1, §8.4) with the rest of the commit, so a forged finding, an accepted proposal the review would
// have rejected, a reaction that makes more than its law, a law that changes after Genesis or a definition taught
// without a contract are refused, while replay (which evaluates no rule) accepts them.
import { describe, expect, it, vi } from 'vitest';
import { defIdOf, findingIdOf, inventionIdOf, testRegistry } from '../../core/src/index.ts';
import type { WorldState } from '../../core/src/index.ts';
import { G2World, M_PARAMS, applyOp, experimentOp, g2With } from '../../core/test/g2-helpers.ts';
import { indepC1 } from '../../core/test/helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

vi.setConfig({ testTimeout: 600_000 });

const PARAMS = g2With({ start: { coin: '200', grain: '80', toolsEvery: '2' } }, M_PARAMS);
const A = 'n/0/0';
const B = 'n/1/0';
const MILL = {
  schema: 'invent-v1',
  key: 'mill',
  actor: A,
  nameB64: 'TWlsbA==',
  place: 'centre',
  inputs: { grain: '9' },
  outputs: { ore: '2' },
  steps: [{ kind: 'method', method: 'grind', inputs: { grain: '9' }, outputs: { ore: '2' } }],
};
const MILL_ID = defIdOf(inventionIdOf('pA', 'mill'));

/** A world driven step by step, with the state after every commit. */
class Recorded {
  readonly w = new G2World(PARAMS);
  readonly states: WorldState[] = [this.w.state];
  accept(as: string, body: object): void {
    this.w.mustAccept(as, body);
    this.states.push(this.w.state);
  }
  tick(n = 1): void {
    for (let i = 0; i < n; i++) {
      this.w.tick();
      this.states.push(this.w.state);
    }
  }
  /** `command` with one stage of `op` for A, then ticks until it ended. */
  run(op: object): void {
    const E = BigInt(this.w.state.head().tick) + 1n;
    this.accept('pA', { schema: 'command-v1', key: `k${String(this.states.length)}`, actor: A, expiresTick: (E + 10n).toString(), plan: [{ after: '0', ops: [op] }] });
    this.tick();
  }
  get last(): number {
    return this.w.commits.length - 1;
  }
  forged(index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> {
    const c = loose(this.w.commits[index]!);
    change(c);
    const f = forgeOn(this.states[index - 1]!, c);
    return historyOf({ commits: this.w.commits.slice(0, index), env: this.w.env }).put(asRecorded(f.commit));
  }
  /** A experiments grind {grain 9} (a finding), invents the mill and has it accepted. */
  static withMill(): Recorded {
    const r = new Recorded();
    r.run(experimentOp('grind', { grain: 9 }));
    r.accept('pA', MILL);
    r.tick(19);
    expect(r.w.state.get('know', [A, MILL_ID])).toBeDefined();
    return r;
  }
}

function expectRefused(result: VerifyResult, commitNo: number): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject({ commitNo: String(commitNo) });
}

const controlRow = (c: LooseCommit, table: string, key: unknown): LooseChange | undefined => c.record.control.find((ch) => ch.table === table && indepC1(ch.key) === indepC1(key));

describe('research forgeries (phase3-rules-m3 §6, §7, §8)', () => {
  it('the honest history verifies (experiment, invention, review, APPLY)', () => {
    const r = Recorded.withMill();
    r.run(applyOp(MILL_ID));
    expect(r.w.qty(A, 'ore')).toBe('2');
    expect(verify(historyOf(r.w), testRegistry())).toMatchObject({ ok: true });
  });

  it('a finding the experiment did not make (an incomplete outcome recorded as a finding)', () => {
    const r = new Recorded();
    r.run(experimentOp('grind', { grain: 5 })); // partial: no finding
    const index = r.last;
    expect(r.w.state.findingIdsOf(A)).toEqual([]);
    const id = findingIdOf('grind', 'centre', { grain: '5' }, { ore: '2' });
    const h = r.forged(index, (c) => {
      c.record.control.push({ table: 'finding', key: [A, id], before: null, after: { actorId: A, findingId: id, method: 'grind', place: 'centre', inputs: { grain: '5' }, outputs: { ore: '2' }, x: '30', y: '10', tick: c.record.tickAfter } });
    });
    expect(replay(h, { resume: true }).state.get('finding', [A, id])).toBeDefined();
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a proposal accepted that the review rejects (no evidence): its definition and know row forged', () => {
    const r = new Recorded();
    r.accept('pA', { ...MILL, key: 'bare' });
    r.tick(18);
    const index = r.last + 1;
    r.tick();
    const id = inventionIdOf('pA', 'bare');
    expect(r.w.state.get('invention', id)?.status).toBe('rejected');
    const h = r.forged(index, (c) => {
      const row = controlRow(c, 'invention', id)!;
      const defId = defIdOf(id);
      Object.assign(row.after!, { status: 'accepted', reasons: [], def: defId });
      c.record.control.push({ table: 'def', key: defId, before: null, after: { defId, inventor: A, nameB64: MILL.nameB64, place: 'centre', inputs: MILL.inputs, outputs: MILL.outputs, steps: MILL.steps, methods: ['grind'], flatSteps: '1', createdTick: c.record.tickAfter, invention: id } });
      c.record.control.push({ table: 'know', key: [A, defId], before: null, after: { actorId: A, defId, tick: c.record.tickAfter, via: 'invented', contract: null } });
    });
    expect(replay(h, { resume: true }).state.get('know', [A, defIdOf(id)])).toBeDefined();
    expectRefused(verify(h, testRegistry()), index);
  });

  it('an APPLY that makes more than its definition (ore + 3 instead of + 2)', () => {
    const r = Recorded.withMill();
    r.run(applyOp(MILL_ID));
    const index = r.last;
    const before = r.states[index - 1]!;
    const h = r.forged(index, (c) => {
      const d = c.deltas.find((x) => x.changes.some((ch) => ch.table === 'balance' && indepC1(ch.key) === indepC1([A, 'ore'])))!;
      const ore = d.changes.find((ch) => ch.table === 'balance' && indepC1(ch.key) === indepC1([A, 'ore']))!;
      (ore.after as { qty: string }).qty = (BigInt(before.get('balance', [A, 'ore'])!.qty) + 3n).toString();
      const ledger = d.changes.find((ch) => ch.table === 'ledger' && ch.key === 'ore')!;
      (ledger.after as { sources: { transform: string } }).sources.transform = '3';
    });
    expect(replay(h, { resume: true }).state.get('balance', [A, 'ore'])?.qty).toBe('3');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a law that changes after Genesis (a quiet tick that lowers a minGrade)', () => {
    const r = new Recorded();
    r.tick();
    const index = r.last;
    const law = r.states[index - 1]!.rows('law').find((l) => l.place !== 'centre' && l.minGrade !== '0')!;
    const h = r.forged(index, (c) => {
      c.deltas.push({
        deltaSeq: (BigInt(r.states[index - 1]!.get('counters', 'counters')!.deltaSeq) + BigInt(c.deltas.length) + 1n).toString(),
        tick: c.record.tickAfter,
        execIndex: c.record.executed.length.toString(),
        class: 'V',
        cause: { jobId: 'sys/research', orderId: null, stage: null },
        rules: c.record.rules,
        ops: [],
        changes: [{ table: 'law', key: [law.method, law.place], before: JSON.parse(JSON.stringify(law)), after: { ...law, minGrade: '0' } }],
        rng: [],
      });
      const base = JSON.parse(JSON.stringify(r.states[index - 1]!.get('counters', 'counters'))) as Record<string, string>;
      const counters = c.record.control.find((ch) => ch.table === 'counters');
      if (counters === undefined) c.record.control.splice(c.record.control.findIndex((ch) => ch.table > 'counters'), 0, { table: 'counters', key: 'counters', before: base, after: { ...base, deltaSeq: c.deltas.at(-1)!.deltaSeq } });
      else (counters.after as { deltaSeq: string }).deltaSeq = c.deltas.at(-1)!.deltaSeq;
    });
    expect(replay(h, { resume: true }).state.get('law', [law.method, law.place])?.minGrade).toBe('0');
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a definition known without being invented or taught (a know row slipped into a quiet tick)', () => {
    const r = Recorded.withMill();
    r.tick();
    const index = r.last;
    const h = r.forged(index, (c) => {
      c.record.control.push({ table: 'know', key: [B, MILL_ID], before: null, after: { actorId: B, defId: MILL_ID, tick: c.record.tickAfter, via: 'taught', contract: null } });
    });
    expect(replay(h, { resume: true }).state.get('know', [B, MILL_ID])).toBeDefined();
    expectRefused(verify(h, testRegistry()), index);
  });

  it('a forget-v1 of a finding that also drops a definition the body knows', () => {
    const r = Recorded.withMill();
    r.accept('pA', { schema: 'forget-v1', key: 'f', actor: A, def: null, finding: findingIdOf('grind', 'centre', { grain: '9' }, { ore: '2' }) });
    const index = r.last;
    const h = r.forged(index, (c) => {
      c.record.control.push({ table: 'know', key: [A, MILL_ID], before: JSON.parse(JSON.stringify(r.states[index - 1]!.get('know', [A, MILL_ID]))), after: null });
    });
    expect(replay(h, { resume: true }).state.get('know', [A, MILL_ID])).toBeUndefined();
    expectRefused(verify(h, testRegistry()), index);
  });
});
