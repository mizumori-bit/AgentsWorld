// Diagnostics for the economy bench (phase2-economy round 2): the NPCs' arbitrage (trade intents,
// deliveries, the spreads they knew and why they did not act) and where NPC coin goes. Read-only: it
// reconstructs each think from the records and the rows, and never changes a world.
/* eslint-disable @typescript-eslint/no-non-null-assertion -- a bench: lookups of rows the rules guarantee */
import { beliefsAfter, bidOf, candidatesOf, choose, intentAtThinking, mindConstants, perceive, searchWindow } from '../src/index.ts';
import type { CommitBundle, G2Env, MindRow, TradeIntent, ViewBelief, WorldState } from '../src/index.ts';
import { mapSteps } from '../src/index.ts';

const TRADED = ['grain', 'ore', 'tools', 'wood'] as const;
type Traded = (typeof TRADED)[number];

type Live = { intent: TradeIntent; set: bigint };

export class TradeDiag {
  readonly env: G2Env;
  /** intents set, delivered, dropped, per "r from→to" */
  readonly intents = { set: new Map<string, number>(), delivered: new Map<string, number>(), dropped: new Map<string, number>(), dropReasons: new Map<string, number>() };
  /** thinks: how many had a trade candidate, chose it, and what beat it */
  thinks = 0;
  thinksWithTrade = 0;
  thinksChoseTrade = 0;
  readonly beatenBy = new Map<string, number>();
  /** thinks without any trade candidate: why the best known spread was not a candidate */
  readonly blocked = new Map<string, number>();
  /** the best known spread per think: profit per unit, the walk penalty, and the would-be utility */
  readonly spreads: { profit: number; q: number; walk: number; utility: number; winner: number; resource: string }[] = [];
  readonly live = new Map<string, Live>();
  /** per market: coin in and out, by cause */
  readonly marketFlows: Record<string, Record<string, number>> = {};
  /** per NPC: earned by sales, spent on purchases (by resource), tax paid, tools crafted */
  readonly npc = new Map<string, { earned: Record<string, number>; spent: Record<string, number>; tax: number; crafted: number }>();

  constructor(env: G2Env) {
    this.env = env;
  }

  #npc(a: string): { earned: Record<string, number>; spent: Record<string, number>; tax: number; crafted: number } {
    let e = this.npc.get(a);
    if (e === undefined) {
      e = { earned: {}, spent: {}, tax: 0, crafted: 0 };
      this.npc.set(a, e);
    }
    return e;
  }

  onTick(before: WorldState, after: WorldState, commit: CommitBundle): void {
    const T = BigInt(commit.record.tickAfter);
    const internal = (a: string): boolean => after.get('npc', a)?.controller === 'internal';
    // coin flows of the markets
    for (const d of commit.deltas) {
      const order = d.cause.orderId === null ? undefined : after.get('order', d.cause.orderId);
      const who = order === undefined ? 'daily' : internal(order.actorId) ? 'npc' : 'other';
      const kind = d.ops.map((o) => o.kind).join('+') || 'job';
      for (const ch of d.changes) {
        if (ch.table !== 'balance') continue;
        const [owner, res] = ch.key as [string, string];
        if (res !== 'coin' || after.get('settlement', owner) === undefined) continue;
        const delta = Number(BigInt((ch.after as { qty: string } | null)?.qty ?? '0') - BigInt((ch.before as { qty: string } | null)?.qty ?? '0'));
        const m = (this.marketFlows[owner] ??= {});
        const k = `${who} ${kind}`;
        m[k] = (m[k] ?? 0) + delta;
      }
    }
    // coin flows of the NPCs
    for (const d of commit.deltas) {
      if (d.cause.orderId === null) {
        // the daily job: the tax (coin out of persons)
        for (const ch of d.changes) {
          if (ch.table !== 'balance') continue;
          const row = ch.after as { actorId: string; resource: string; qty: string };
          const was = ch.before as { qty: string } | null;
          if (row.resource !== 'coin' || !internal(row.actorId) || was === null) continue;
          const paid = Number(BigInt(was.qty) - BigInt(row.qty));
          if (paid > 0) this.#npc(row.actorId).tax += paid;
        }
        continue;
      }
      const order = after.get('order', d.cause.orderId);
      if (order === undefined || !internal(order.actorId)) continue;
      const coin = d.changes.find((ch) => ch.table === 'balance' && JSON.stringify(ch.key) === JSON.stringify([order.actorId, 'coin']));
      const delta = coin === undefined ? 0 : Number(BigInt((coin.after as { qty: string }).qty) - BigInt((coin.before as { qty: string } | null)?.qty ?? '0'));
      for (const op of d.ops) {
        if (op.kind === 'SELL') {
          const e = this.#npc(order.actorId);
          e.earned[op.resource] = (e.earned[op.resource] ?? 0) + delta;
          const l = this.live.get(order.actorId);
          if (l !== undefined && l.intent.resource === op.resource) {
            const body = after.get('body', order.actorId)!;
            const at = after.rows('settlement').find((s) => s.x === body.x && s.y === body.y)?.settlementId;
            if (at === l.intent.to) {
              const k = `${l.intent.resource} ${l.intent.from}→${l.intent.to}`;
              this.intents.delivered.set(k, (this.intents.delivered.get(k) ?? 0) + 1);
              this.live.delete(order.actorId);
            }
          }
        } else if (op.kind === 'BUY') {
          const e = this.#npc(order.actorId);
          e.spent[op.resource] = (e.spent[op.resource] ?? 0) - delta;
        } else if (op.kind === 'CRAFT') this.#npc(order.actorId).crafted += 1;
      }
    }
    // thinks: intents and candidates
    for (const ch of commit.record.control) {
      if (ch.table !== 'mind' || ch.before === null || ch.after === null) continue;
      const a = ch.key as string;
      const was = (ch.before as MindRow).intent;
      const now = (ch.after as MindRow).intent;
      const same = (p: TradeIntent | null, q: TradeIntent | null): boolean => JSON.stringify(p) === JSON.stringify(q);
      if (was !== null && !same(was, now) && this.live.has(a)) {
        const k = `${was.resource} ${was.from}→${was.to}`;
        this.intents.dropped.set(k, (this.intents.dropped.get(k) ?? 0) + 1);
        const held = BigInt(after.get('balance', [a, was.resource])?.qty ?? '0');
        const reason = T > BigInt(was.untilTick) ? 'expired' : held === 0n ? 'not held' : 'sale impossible';
        this.intents.dropReasons.set(reason, (this.intents.dropReasons.get(reason) ?? 0) + 1);
        this.live.delete(a);
      }
      if (now !== null && !same(was, now)) {
        const k = `${now.resource} ${now.from}→${now.to}`;
        this.intents.set.set(k, (this.intents.set.get(k) ?? 0) + 1);
        this.live.set(a, { intent: now, set: T });
      }
      this.#think(before, after, commit, a, T);
    }
  }

  /** Reconstruct the think of `a` at T and classify its trade options. */
  #think(_before: WorldState, after: WorldState, commit: CommitBundle, a: string, T: bigint): void {
    const draft = after.edit();
    for (const ch of commit.record.control) {
      if (ch.table === 'mind' && ch.key === a) draft.put('mind', a, ch.before as never);
      if (ch.table === 'belief' && (ch.key as string[])[0] === a) {
        if (ch.before === null) draft.delete('belief', ch.key);
        else draft.put('belief', ch.key, ch.before as never);
      }
    }
    const state = draft.build();
    const view = perceive(state, this.env, a, T);
    const k = mindConstants(this.env, after.get('rules', 'rules')!.rules);
    const beliefs = beliefsAfter(view);
    const intent = intentAtThinking(view);
    if (intent !== null) return; // a carrier: its committed sale is its only candidate
    const cands = candidatesOf(view, searchWindow(view).dist, k, beliefs, intent);
    const winner = choose(view, k, cands);
    this.thinks += 1;
    this.#record(state, view, k, beliefs, cands, a, T);
    const trades = cands.filter((c) => c.key.startsWith('trade:'));
    if (trades.length > 0) {
      this.thinksWithTrade += 1;
      const best = trades.reduce((m, c) => (c.utility > m.utility ? c : m));
      if (winner.key.startsWith('trade:')) this.thinksChoseTrade += 1;
      else {
        const kind = winner.key.split(':')[0]!;
        this.beatenBy.set(kind, (this.beatenBy.get(kind) ?? 0) + 1);
      }
      const [, r, s, u] = best.key.split(':') as [string, Traded, string, string];
      const b = beliefs.find((x) => x.settlementId === s)!;
      const v = beliefs.find((x) => x.settlementId === u)!;
      const profit = bidOf(BigInt(v.prices[r]), k.bidPerMille) - BigInt(b.prices[r]);
      const q = BigInt((best.op as { qty: string }).qty);
      const walk = 100n + 5n * profit * q + 20n * BigInt(view.traits.thrift) - best.utility;
      this.spreads.push({ profit: Number(profit), q: Number(q), walk: Number(walk), utility: Number(best.utility), winner: Number(winner.utility), resource: r });
      return;
    }
    // no trade candidate: the first condition that stops the best known spread
    let bestReason: { profit: bigint; reason: string } | null = null;
    const coin = BigInt(view.holdings.coin);
    for (const b of beliefs) {
      for (const u of beliefs) {
        if (u.settlementId === b.settlementId) continue;
        for (const r of TRADED) {
          const profit = bidOf(BigInt(u.prices[r]), k.bidPerMille) - BigInt(b.prices[r]);
          if (profit < 1n) continue;
          const reason = reasonOf(view.position, state, b, u, r, coin);
          if (bestReason === null || profit > bestReason.profit) bestReason = { profit, reason };
        }
      }
    }
    const why = beliefs.length < 2 ? 'knows one market' : bestReason === null ? 'no spread known' : bestReason.reason;
    this.blocked.set(why, (this.blocked.get(why) ?? 0) + 1);
  }

  /** raw think records (JSON lines) for offline evaluation of alternative trade terms */
  readonly rows: string[] = [];
  readonly #dist = new Map<string, bigint | null>();

  #steps(state: WorldState, from: { readonly x: string; readonly y: string }, to: { readonly x: string; readonly y: string }): bigint | null {
    const key = `${from.x},${from.y}>${to.x},${to.y}`;
    if (!this.#dist.has(key)) this.#dist.set(key, mapSteps(state, from, to));
    return this.#dist.get(key)!;
  }

  #record(state: WorldState, view: ReturnType<typeof perceive>, k: ReturnType<typeof mindConstants>, beliefs: readonly ViewBelief[], cands: readonly { key: string; utility: bigint }[], a: string, T: bigint): void {
    let nt: { key: string; utility: bigint } | null = null;
    for (const c of cands) if (!c.key.startsWith('trade:') && (nt === null || c.utility > nt.utility)) nt = c;
    const sp: (string | number)[][] = [];
    for (const b of beliefs) {
      const travel = this.#steps(state, view.position, b);
      if (travel === null) continue;
      for (const u of beliefs) {
        if (u.settlementId === b.settlementId) continue;
        const D = this.#steps(state, b, u);
        if (D === null) continue;
        for (const r of TRADED) {
          const ask = BigInt(b.prices[r]);
          const profit = bidOf(BigInt(u.prices[r]), k.bidPerMille) - ask;
          if (profit < 1n) continue;
          sp.push([r, b.settlementId, u.settlementId, Number(profit), Number(ask), Number(b.askDepth[r]), Number(u.bidDepth[r]), Number(travel), Number(D), Number(u.prices[r])]);
        }
      }
    }
    const h = view.holdings;
    this.rows.push(
      JSON.stringify({
        T: Number(T),
        a,
        coin: Number(h.coin),
        hold: [Number(h.grain), Number(h.ore), Number(h.tools), Number(h.wood)],
        t: Number(view.traits.thrift),
        d: Number(view.traits.diligence),
        fat: Number(view.vital.fatigue),
        nt: nt === null ? null : [nt.key.split(':')[0], Number(nt.utility)],
        sp,
      }),
    );
  }

  summary(): unknown {
    const obj = (m: Map<string, number>): Record<string, number> => Object.fromEntries([...m].sort((p, q) => q[1] - p[1]));
    const s = this.spreads;
    const avg = (f: (v: (typeof s)[number]) => number): number => (s.length === 0 ? 0 : Math.round((s.reduce((t, v) => t + f(v), 0) / s.length) * 10) / 10);
    return {
      intents: { set: obj(this.intents.set), delivered: obj(this.intents.delivered), dropped: obj(this.intents.dropped), dropReasons: obj(this.intents.dropReasons), live: this.live.size },
      thinks: this.thinks,
      thinksWithTrade: this.thinksWithTrade,
      thinksChoseTrade: this.thinksChoseTrade,
      tradeBeatenBy: obj(this.beatenBy),
      noTradeCandidate: obj(this.blocked),
      tradeCandidates: { n: s.length, profitPerUnit: avg((v) => v.profit), q: avg((v) => v.q), walkPenalty: avg((v) => v.walk), utility: avg((v) => v.utility), winnerUtility: avg((v) => v.winner) },
    };
  }

  npcSummary(after: WorldState): unknown {
    const rows = [...this.npc.entries()].map(([a, e]) => ({ a, coin: Number(after.get('balance', [a, 'coin'])?.qty ?? '0'), ...e }));
    rows.sort((p, q) => q.coin - p.coin);
    return rows;
  }
}

function reasonOf(at: { x: string; y: string }, state: WorldState, b: ViewBelief, u: ViewBelief, r: Traded, coin: bigint): string {
  if (BigInt(b.askDepth[r]) < 1n) return `no stock to buy (${r})`;
  if (BigInt(u.bidDepth[r]) < 1n) return `no depth to sell (${r})`;
  if (coin < BigInt(b.prices[r])) return `no coin (${r})`;
  if (mapSteps(state, at, b) === null || mapSteps(state, b, u) === null) return 'unreachable';
  return `other (${r})`;
}
