// Random histories (commands, cancels, ticks, re-sends, adoptions, rule switches):
// verify succeeds, and replay reproduces the live roots at every commit, from
// Genesis and from mid-history snapshots alike.
import { readFileSync, readdirSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { testRegistry } from '../../core/src/index.ts';
import type { Head, WorldState } from '../../core/src/index.ts';
import { WORLD_ID, indepC1 } from '../../core/test/helpers.ts';
import { drive, fcParams, scenarioArb } from '../../core/test/history.ts';
import { MemoryHistory, replay, snapshotOf, verify } from '../src/index.ts';
import { asRecorded, loose, reseal } from './forge.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

describe('property: verify and replay agree with the live world', () => {
  it('verify(ok) over the whole history; replay roots equal live roots at every commit', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const states: WorldState[] = [];
        const result = drive(scenario, (step) => {
          if (step.commit !== null) states.push(step.after);
        });
        states.unshift(result.genesisState);
        const manifest = { worldId: WORLD_ID, seed: scenario.seed, params: scenario.params };
        const h = new MemoryHistory(manifest, result.commits);
        const last = result.commits.length - 1;

        const verified = verify(h, testRegistry());
        expect(verified).toMatchObject({ ok: true, code: 'VERIFIED', basis: 'genesis', verifiedCommits: String(last + 1), throughCommit: String(last) });
        if (verified.ok) expect(verified.head).toEqual(result.state.head());

        const heads: Head[] = [];
        for (let k = 0; k <= last; k++) {
          const r = replay(h, { atCommit: BigInt(k) });
          heads.push(r.head);
          expect(r.head).toEqual(states[k]!.head());
          expect(r.state.stateRoot).toBe(result.commits[k]!.record.stateRoot);
          expect(r.state.controlRoot).toBe(result.commits[k]!.record.controlRoot);
          expect(r.state.logHead).toBe(result.commits[k]!.hash);
        }
        const end = replay(h, { resume: true });
        expect(indepC1(end.state.dump())).toBe(indepC1(result.state.dump()));
        expect(end.state.recomputeRoots()).toEqual({ stateRoot: result.state.stateRoot, controlRoot: result.state.controlRoot });

        // atTick(T) for every tick the history reached
        const lastTick = Number(result.state.head().tick);
        for (let T = 0; T <= lastTick; T++) {
          const r = replay(h, { atTick: BigInt(T) });
          const establishing = T === 0 ? 0 : result.commits.findIndex((c) => c.record.kind === 'tick' && c.record.tickAfter === String(T));
          expect(r.commitNo).toBe(String(establishing));
          expect(r.head).toEqual(heads[establishing]);
        }
      }),
      fcParams(40),
    );
  });

  it('replay and verify from a mid-history snapshot equal replay from Genesis', () => {
    fc.assert(
      fc.property(scenarioArb, fc.nat({ max: 1000 }), (scenario, pick) => {
        const states: WorldState[] = [];
        const result = drive(scenario, (step) => {
          if (step.commit !== null) states.push(step.after);
        });
        states.unshift(result.genesisState);
        const last = result.commits.length - 1;
        const mid = pick % (last + 1);
        const manifest = { worldId: WORLD_ID, seed: scenario.seed, params: scenario.params };
        const h = new MemoryHistory(manifest, result.commits, [snapshotOf(states[mid]!)]);

        const viaSnapshot = replay(h, { resume: true, fromSnapshot: BigInt(mid) });
        const viaGenesis = replay(h, { resume: true });
        expect(viaSnapshot.head).toEqual(viaGenesis.head);
        expect(indepC1(viaSnapshot.state.dump())).toBe(indepC1(viaGenesis.state.dump()));
        expect(viaSnapshot).toMatchObject({ basis: 'snapshot', startCommitNo: String(mid), appliedCommits: String(last - mid) });

        // a tail-only source (snapshot + later commits) gives the same end state
        const tail = new MemoryHistory(manifest, result.commits.slice(mid + 1), [snapshotOf(states[mid]!)]);
        expect(replay(tail, { resume: true, fromSnapshot: BigInt(mid) }).head).toEqual(viaGenesis.head);

        const verified = verify(h, testRegistry(), { fromSnapshot: BigInt(mid) });
        expect(verified).toMatchObject({ ok: true, basis: 'trusted-boundary', trustedBoundary: String(mid), verifiedCommits: String(last - mid) });
        if (verified.ok) expect(verified.head).toEqual(result.state.head());
      }),
      fcParams(40),
    );
  });

  it('any single-field alteration of a recorded commit, however it is re-sealed, makes verify fail at or before that commit', () => {
    fc.assert(
      fc.property(scenarioArb, fc.nat({ max: 1000 }), fc.constantFrom('cutoff', 'tickAfter', 'stateRoot', 'controlRoot', 'rules', 'kind'), (scenario, pick, field) => {
        const result = drive(scenario);
        const last = result.commits.length - 1;
        if (last === 0) return;
        const target = 1 + (pick % last);
        const manifest = { worldId: WORLD_ID, seed: scenario.seed, params: scenario.params };
        const h = new MemoryHistory(manifest, result.commits);
        const c = loose(h.commit(BigInt(target))!);
        const record = c.record as unknown as Record<string, string>;
        record[field] = field === 'kind' ? (record[field] === 'tick' ? 'accept' : 'tick') : `${record[field]!.slice(0, -1)}${record[field]!.endsWith('1') ? '2' : '1'}`;
        h.put(asRecorded(reseal(c)));
        const verified = verify(h, testRegistry());
        expect(verified.ok).toBe(false);
        if (!verified.ok) {
          expect(verified.code).toBe('CORRUPT_HISTORY');
          if (verified.code === 'CORRUPT_HISTORY') expect(verified.mismatch.commitNo).toBe(String(target));
          expect(verified.verifiedCommits).toBe(String(target));
        }
      }),
      fcParams(40),
    );
  });
});

describe('structure: replay and verify cannot reach a decision provider', () => {
  const root = new URL('../', import.meta.url);

  it('@mw/verify declares only @mw/canon and @mw/core as dependencies', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as Record<string, Record<string, string> | undefined>;
    expect(Object.keys(pkg['dependencies'] ?? {}).sort()).toEqual(['@mw/canon', '@mw/core']);
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
  });

  it('no source file of @mw/verify imports anything but @mw/canon, @mw/core and its own files', () => {
    const src = new URL('src/', root);
    const files = readdirSync(src).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual(['history.ts', 'index.ts', 'replay.ts', 'verify.ts']);
    for (const file of files) {
      const text = readFileSync(new URL(file, src), 'utf8');
      const imports = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]!);
      for (const spec of imports) expect(spec, `${file} imports ${spec}`).toMatch(/^(@mw\/canon|@mw\/core|\.\/[a-z]+\.ts)$/);
      expect(imports.filter((spec) => spec.includes('decision'))).toEqual([]); // no import path mentions the decision package
      expect(text).not.toMatch(/\brequire\s*\(/);
      expect(text).not.toMatch(/\bimport\s*\(/); // no dynamic import
    }
  });

  it('@mw/core does not depend on the decision package either', () => {
    const corePkg = JSON.parse(readFileSync(new URL('../core/package.json', root), 'utf8')) as Record<string, Record<string, string> | undefined>;
    expect(Object.keys(corePkg['dependencies'] ?? {})).toEqual(['@mw/canon']);
  });
});
