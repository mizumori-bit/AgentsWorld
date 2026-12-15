// The research reads for the gateway (phase3-rules-m3 §13), on hand-made boundaries: one page of a body's research in
// one read — its findings, its proposals under review, the definitions it knows with the columns its owner may see,
// and the newest decided proposals — then the older decided ones page by page; and one proposal by its id. For anybody
// but the body's owner, all of it is NOT_AVAILABLE.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseStrict } from '@mw/canon';
import { genesis, makeWorldEnv } from '@mw/core';
import type { DefRow, InventionRow, WorldState } from '@mw/core';
import { DEFAULT_DECIDED_PAGE, inventionOf, researchPageOf } from '../src/index.ts';

const PARAMS = parseStrict(readFileSync(new URL('../../../fixtures/g2/params.json', import.meta.url)));
const SEED = readFileSync(new URL('../../../fixtures/g2/seed.txt', import.meta.url), 'utf8').trim();
const G = genesis(makeWorldEnv(SEED, PARAMS)).state;
const A = 'n/0/0';
const B = 'n/1/0';
const NA = { code: 'NOT_AVAILABLE', retryable: false };

const hex = (n: number): string => n.toString(16).padStart(24, '0');
const bag = { grain: '9' };
const out = { ore: '2' };
const step = { kind: 'method' as const, method: 'grind', inputs: bag, outputs: out };

function invention(n: number, actor: string, decideTick: number, status: InventionRow['status']): InventionRow {
  return { inventionId: `i/${hex(n)}`, actor, nameB64: 'eA==', place: 'centre', inputs: bag, outputs: out, steps: [step], openedTick: '1', decideTick: String(decideTick), status, reasons: [], def: null };
}

function definition(n: number, inventor: string): DefRow {
  return { defId: `d/${hex(n)}`, inventor, nameB64: 'eQ==', place: 'centre', inputs: bag, outputs: out, steps: [step], methods: ['grind'], flatSteps: '1', createdTick: '5', invention: `i/${hex(n)}` };
}

/** pA's body A: 25 decided proposals (decideTick 100 - n div 2, so ties), 2 under review, a finding, two definitions (one its own); pB's B: one of each. */
function world(): WorldState {
  const d = G.edit();
  for (let n = 1; n <= 25; n++) d.put('invention', `i/${hex(n)}`, invention(n, A, 100 - Math.floor(n / 2), n % 3 === 0 ? 'rejected' : n % 5 === 0 ? 'abandoned' : 'accepted'));
  d.put('invention', `i/${hex(41)}`, invention(41, A, 300, 'reviewing'));
  d.put('invention', `i/${hex(40)}`, invention(40, A, 200, 'reviewing'));
  d.put('invention', `i/${hex(90)}`, invention(90, B, 150, 'accepted'));
  d.put('finding', [A, 'a'.repeat(24)], { actorId: A, findingId: 'a'.repeat(24), method: 'grind', place: 'centre', inputs: bag, outputs: out, x: '1', y: '1', tick: '2' });
  for (const [n, inventor] of [[1, A], [90, B]] as const) d.put('def', `d/${hex(n)}`, definition(n, inventor));
  d.put('know', [A, `d/${hex(1)}`], { actorId: A, defId: `d/${hex(1)}`, tick: '5', via: 'invented', contract: null });
  d.put('know', [A, `d/${hex(90)}`], { actorId: A, defId: `d/${hex(90)}`, tick: '6', via: 'taught', contract: 'c/x' });
  d.put('know', [B, `d/${hex(90)}`], { actorId: B, defId: `d/${hex(90)}`, tick: '5', via: 'invented', contract: null });
  return d.build();
}

/** The decided proposals of A, newest first: decideTick descending, then inventionId in byte order. */
const expectedOrder = Array.from({ length: 25 }, (_, i) => i + 1)
  .sort((x, y) => Math.floor(x / 2) - Math.floor(y / 2) || x - y)
  .map((n) => `i/${hex(n)}`);

describe('a page of a body’s research (phase3-rules-m3 §13)', () => {
  it('the first page: findings, proposals under review in the order they are decided, knowledge with its visible columns, the newest decided proposals', () => {
    const s = world();
    const page = researchPageOf(s, { principalId: 'pA' });
    if (page.code !== 'OK') throw new Error(page.code);
    expect(page.actorId).toBe(A); // the living body, by default
    expect(page.findings).toHaveLength(1);
    expect(page.reviewing?.map((i) => i.inventionId)).toEqual([`i/${hex(40)}`, `i/${hex(41)}`]);
    expect(page.decided.map((i) => i.inventionId)).toEqual(expectedOrder.slice(0, DEFAULT_DECIDED_PAGE));
    expect(page.older).toBe(expectedOrder[DEFAULT_DECIDED_PAGE - 1]);
    // knowledge in one read: the own definition with the inventor's columns, the taught one with the visible ones only
    expect(page.knows).toEqual([
      { actorId: A, defId: `d/${hex(1)}`, tick: '5', via: 'invented', contract: null, definition: definition(1, A) },
      { actorId: A, defId: `d/${hex(90)}`, tick: '6', via: 'taught', contract: 'c/x', definition: { defId: `d/${hex(90)}`, nameB64: 'eQ==', place: 'centre', inputs: bag, outputs: out, steps: [step] } },
    ]);
  });

  it('later pages: only the next decided proposals, until older is null; a proposal decided meanwhile does not disturb them', () => {
    let s = world();
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = researchPageOf(s, { principalId: 'pA', actorId: A, max: 7, ...(before === undefined ? {} : { before }) });
      if (page.code !== 'OK') throw new Error(page.code);
      if (before !== undefined) expect(Object.keys(page).sort()).toEqual(['actorId', 'code', 'decided', 'older', 'retryable', 'tick']);
      seen.push(...page.decided.map((i) => i.inventionId));
      if (page.older === null) break;
      before = page.older;
      // the newest proposal of all is decided between two pages
      if (seen.length === 7) {
        const d = s.edit();
        d.put('invention', `i/${hex(41)}`, invention(41, A, 300, 'accepted'));
        s = d.build();
      }
    }
    expect(seen).toEqual(expectedOrder);
    expect(researchPageOf(s, { principalId: 'pA', max: 1 })).toMatchObject({ decided: [{ inventionId: `i/${hex(41)}` }] });
  });

  it('NOT_AVAILABLE: another principal (a delegate too: see the gateway secrecy test), no living body, a malformed page, a before that is not a decided proposal of the body', () => {
    const s = world();
    expect(researchPageOf(s, { principalId: 'pB', actorId: A })).toEqual(NA);
    expect(researchPageOf(s, { principalId: 'nobody' })).toEqual(NA);
    for (const max of [0, 201, 1.5]) expect(researchPageOf(s, { principalId: 'pA', max })).toEqual(NA);
    for (const before of [`i/${hex(40)}`, `i/${hex(90)}`, `i/${hex(99)}`, 'x']) expect(researchPageOf(s, { principalId: 'pA', before }), before).toEqual(NA);
    expect(researchPageOf(s, { principalId: 'pB' })).toMatchObject({ code: 'OK', actorId: B, decided: [{ inventionId: `i/${hex(90)}` }], older: null });
  });

  it('one proposal by its id, for the owner of its body only', () => {
    const s = world();
    expect(inventionOf(s, 'pA', `i/${hex(3)}`)).toMatchObject({ code: 'OK', invention: { inventionId: `i/${hex(3)}`, status: 'rejected' } });
    expect(inventionOf(s, 'pB', `i/${hex(3)}`)).toEqual(NA);
    expect(inventionOf(s, 'pA', `i/${hex(90)}`)).toEqual(NA);
    expect(inventionOf(s, 'pA', `i/${hex(99)}`)).toEqual(NA);
  });
});
