// Replay and Verify of histories with markets and beliefs (phase1-rules-m3):
// SELL / BUY deltas, the daily price move and belief writes replay like any
// other rows, and Verify re-executes them, so a sale at another price, a belief
// about a market the NPC cannot see, an altered remembered depth, a trade intent
// nobody chose and a price move outside the daily job are caught even when every
// root, hash and ledger total is consistent.
import { describe, expect, it, vi } from 'vitest';
import { testRegistry } from '../../core/src/index.ts';
import type { WorldState } from '../../core/src/index.ts';
import { BELIEF_PARAMS, BELIEF_SEED, G2World, G2_PARAMS, G2_SEED, M_PARAMS, buy, sell } from '../../core/test/g2-helpers.ts';
import { indepC1 } from '../../core/test/helpers.ts';
import { replay, verify } from '../src/index.ts';
import type { VerifyResult } from '../src/index.ts';
import { asRecorded, forgeOn, historyOf, loose } from './forge.ts';
import type { LooseChange, LooseCommit } from './forge.ts';

// Heavy properties: give them room when the whole repository runs at once (the root default is 60 s).
vi.setConfig({ testTimeout: 600_000 });

function expectMismatch(result: VerifyResult, expected: { commitNo: string; what: string; table?: string; key?: unknown }): void {
  expect(result.ok).toBe(false);
  if (result.ok || result.code !== 'CORRUPT_HISTORY') throw new Error(`expected CORRUPT_HISTORY, got ${JSON.stringify(result)}`);
  expect(result.mismatch).toMatchObject(expected);
}

/** A world in which people trade at their settlement's market; states after every commit. */
function trading(): { w: G2World; states: WorldState[]; sale: number } {
  const w = new G2World(M_PARAMS);
  const states: WorldState[] = [w.state];
  const step = (f: () => unknown): void => {
    const n = w.commits.length;
    f();
    for (let i = n; i < w.commits.length; i++) states.push(w.state);
  };
  step(() => w.order('pA', 'n/0/0', sell('grain', 2)));
  step(() => w.order('pB', 'n/1/1', buy('grain', 3)));
  step(() => w.tick()); // T=1: the sale and the purchase
  const sale = w.commits.length - 1;
  for (let i = 0; i < 6; i++) step(() => w.tick()); // T=4 starts day 1: prices move
  return { w, states, sale };
}

describe('verify and replay a history with trades and price moves', () => {
  const { w, states } = trading();

  it('verifies from Genesis and replays to every state', () => {
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true, verifiedCommits: String(w.commits.length) });
    for (let k = 0; k < states.length; k++) expect(replay(historyOf(w), { atCommit: BigInt(k) }).head).toEqual(states[k]!.head());
    expect(w.state.get('market', 's/0')?.prices).not.toEqual(states[0]!.get('market', 's/0')?.prices);
  });
});

describe('market forgeries', () => {
  const { w, states, sale } = trading();
  const forgeAt = (index: number, change: (c: LooseCommit) => void): ReturnType<typeof historyOf> => {
    const c = loose(w.commits[index]!);
    change(c);
    const forged = forgeOn(states[index - 1]!, c);
    return historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
  };
  const changeOf = (changes: LooseChange[], table: string, key: unknown): LooseChange => changes.find((ch) => ch.table === table && indepC1(ch.key) === indepC1(key))!;

  it('a sale at a price other than the posted one (coin still conserved): replay accepts it, verify does not', () => {
    const h = forgeAt(sale, (c) => {
      const d = c.deltas.find((x) => x.ops.some((op) => op['kind'] === 'SELL'))!;
      // n/0/0 sold 2 grain at bid 1; the forgery pays 5 a unit: 8 more coin moves from the market to the seller
      const seller = changeOf(d.changes, 'balance', ['n/0/0', 'coin']);
      const till = changeOf(d.changes, 'balance', ['s/0', 'coin']);
      (seller.after as Record<string, string>)['qty'] = String(BigInt((seller.after as Record<string, string>)['qty']!) + 8n);
      (till.after as Record<string, string>)['qty'] = String(BigInt((till.after as Record<string, string>)['qty']!) - 8n);
    });
    const replayed = replay(h, { resume: true }).state;
    let coin = 0n;
    for (const b of replayed.rows('balance')) if (b.resource === 'coin') coin += BigInt(b.qty);
    expect(coin).toBe(BigInt(replayed.get('ledger', 'coin')!.genesis)); // conserved, and still forged
    expectMismatch(verify(h, testRegistry()), { commitNo: String(sale), what: 'delta', table: 'balance', key: ['n/0/0', 'coin'] });
  });

  it('a price change outside the daily job (slipped into the sale\'s delta): replay accepts it, verify does not', () => {
    const before = states[sale - 1]!.get('market', 's/0')!;
    const h = forgeAt(sale, (c) => {
      const d = c.deltas.find((x) => x.ops.some((op) => op['kind'] === 'SELL'))!;
      d.changes.push({ table: 'market', key: 's/0', before: JSON.parse(JSON.stringify(before)), after: { ...JSON.parse(JSON.stringify(before)), prices: { ...before.prices, grain: '9' } } });
    });
    expect(replay(h, { resume: true }).state.get('market', 's/0')?.prices.grain).toBe('9');
    expectMismatch(verify(h, testRegistry()), { commitNo: String(sale), what: 'delta', table: 'market', key: 's/0' });
  });
});

describe('belief forgeries', () => {
  // the G2 fixture: 22 internal NPCs that think from tick 1 on
  const w = new G2World(G2_PARAMS, G2_SEED);
  const states: WorldState[] = [w.state];
  for (let i = 0; i < 5; i++) {
    w.tick();
    states.push(w.state);
  }
  const index = 1; // tick 1: everybody thinks and sees its home market

  it('every thinking NPC refreshed the belief about its home market, and only that one', () => {
    const beliefs = w.commits[index]!.record.control.filter((ch) => ch.table === 'belief');
    expect(beliefs).toHaveLength(22);
    for (const ch of beliefs) {
      const [actorId, settlementId] = ch.key as [string, string];
      expect(w.state.get('npc', actorId)?.home).toBe(settlementId);
      expect((ch.after as { seenAt: string }).seenAt).toBe('1');
    }
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true });
  });

  it('a belief about a market outside the NPC\'s window: replay accepts it, verify re-thinks and refuses it', () => {
    const thinker = 'n/0/3';
    const far = 's/1';
    const centre = states[0]!.get('settlement', far)!;
    const prices = states[0]!.get('market', far)!.prices;
    const depth = states[0]!.get('belief', [thinker, 's/0'])!; // every market starts alike: the same depth
    const c = loose(w.commits[index]!);
    c.record.control.push({
      table: 'belief',
      key: [thinker, far],
      before: null,
      after: { actorId: thinker, settlementId: far, x: centre.x, y: centre.y, prices: { ...prices }, bidDepth: { ...depth.bidDepth }, askDepth: { ...depth.askDepth }, seenAt: '1' },
    });
    const forged = forgeOn(states[index - 1]!, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('belief', [thinker, far])).toBeDefined();
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'belief', key: [thinker, far] });
  });

  it('a remembered price altered in an honest belief update: verify refuses it', () => {
    const c = loose(w.commits[index]!);
    const belief = c.record.control.find((ch) => ch.table === 'belief')!;
    (belief.after as { prices: Record<string, string> }).prices['tools'] = '1';
    const forged = forgeOn(states[index - 1]!, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'belief', key: belief.key });
  });

  it('a remembered depth altered in an honest belief update (phase1-rules-m3 §7.2): verify refuses it', () => {
    const c = loose(w.commits[index]!);
    const belief = c.record.control.find((ch) => ch.table === 'belief')!;
    (belief.after as { askDepth: Record<string, string> }).askDepth['grain'] = '0';
    const forged = forgeOn(states[index - 1]!, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'belief', key: belief.key });
  });
});

describe('trade intent forgeries (phase1-rules-m3 §7.5)', () => {
  // the G2 fixture at tick 1: every internal NPC thinks, and none of them chooses a trade
  const w = new G2World(G2_PARAMS, G2_SEED);
  const before = w.state;
  w.tick();
  const index = 1;

  it('nobody took up an intent, and the honest history verifies', () => {
    const minds = w.commits[index]!.record.control.filter((ch) => ch.table === 'mind');
    expect(minds).toHaveLength(22);
    for (const ch of minds) expect((ch.after as { intent: unknown }).intent).toBeNull();
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true });
  });

  it('an intent set without a trade choice (control root, log hash and every ledger total consistent): replay accepts it, verify does not', () => {
    const c = loose(w.commits[index]!);
    const mind = c.record.control.find((ch) => ch.table === 'mind')!;
    const actorId = mind.key as string;
    const home = before.get('npc', actorId)!.home;
    const other = home === 's/0' ? 's/1' : 's/0';
    (mind.after as { intent: unknown }).intent = { resource: 'wood', from: home, to: other, untilTick: '289' };
    const forged = forgeOn(before, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('mind', actorId)?.intent).toEqual({ resource: 'wood', from: home, to: other, untilTick: '289' });
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'mind', key: actorId });
  });
});

describe('learning forgeries (phase1-rules-m3 §7.2 失敗からの学習)', () => {
  // the g2-belief world (sight radius 1; n/0/1 works two cells from the centre): find a think of an NPC out of
  // sight of its home market whose last order did not fail MARKET_EMPTY (nothing to learn), then zero a depth of
  // that belief as if it had
  const scenario = { seed: BELIEF_SEED, params: BELIEF_PARAMS };
  const sight = BigInt(scenario.params.laws.sightRadius);
  const w = new G2World(scenario.params, scenario.seed);
  const states: WorldState[] = [w.state];
  for (let i = 0; i < 20; i++) {
    w.tick();
    states.push(w.state);
  }
  const reach = (a: string, b: string): bigint => (BigInt(a) > BigInt(b) ? BigInt(a) - BigInt(b) : BigInt(b) - BigInt(a));
  const found = (() => {
    for (let index = 1; index < w.commits.length; index++) {
      const before = states[index - 1]!;
      const after = states[index]!;
      for (const ch of w.commits[index]!.record.control) {
        if (ch.table !== 'mind') continue;
        const actorId = ch.key as string;
        const home = after.get('settlement', after.get('npc', actorId)!.home)!;
        const body = after.get('body', actorId)!;
        if (reach(home.x, body.x) <= sight && reach(home.y, body.y) <= sight) continue; // home market in sight
        const last = (ch.before as { lastOrder: string | null }).lastOrder;
        if (last !== null && after.get('order', last)?.reason === 'MARKET_EMPTY') continue;
        const belief = before.get('belief', [actorId, home.settlementId])!;
        if (belief.bidDepth.grain === '0') continue;
        return { index, actorId, settlementId: home.settlementId, belief };
      }
    }
    return null;
  })();

  it('the honest history verifies, and some NPC thinks out of sight of its home market', () => {
    expect(found).not.toBeNull();
    expect(verify(historyOf(w), testRegistry())).toMatchObject({ ok: true });
  });

  it('a depth set to "0" without a failed order (seenAt kept, roots and hash consistent): replay accepts it, verify does not', () => {
    const { index, actorId, settlementId, belief } = found!;
    const c = loose(w.commits[index]!);
    expect(c.record.control.some((ch) => ch.table === 'belief' && indepC1(ch.key) === indepC1([actorId, settlementId]))).toBe(false);
    c.record.control.push({
      table: 'belief',
      key: [actorId, settlementId],
      before: JSON.parse(JSON.stringify(belief)),
      after: { ...JSON.parse(JSON.stringify(belief)), bidDepth: { ...belief.bidDepth, grain: '0' } },
    });
    const forged = forgeOn(states[index - 1]!, c);
    const h = historyOf({ commits: w.commits.slice(0, index), env: w.env }).put(asRecorded(forged.commit));
    expect(replay(h, { resume: true }).state.get('belief', [actorId, settlementId])).toMatchObject({ seenAt: belief.seenAt, bidDepth: { grain: '0' } });
    expectMismatch(verify(h, testRegistry()), { commitNo: String(index), what: 'control', table: 'belief', key: [actorId, settlementId] });
  });
});
