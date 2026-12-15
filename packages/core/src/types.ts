import type { CValue } from '@mw/canon';
import type { RuleRegistry } from './registry.ts';
import type { WorldState } from './state.ts';

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** State tables of generator g1 (profile v2 §4.2), ascending byte order. */
export const STATE_TABLES = ['actor', 'balance', 'body', 'cell'] as const;
/** Control tables of every generator (profile v2 §4.2, phase1-rules-m1 §3.8), ascending byte order. */
export const CONTROL_TABLES = [
  'authority',
  'clock',
  'counters',
  'decision',
  'inbox',
  'job',
  'order',
  'principal',
  'rules',
] as const;
/**
 * State tables of generator g2 version 10 (phase1-rules-m2 §3.5, phase1-rules-m3 §3, phase1-rules-m4 §3, phase2-rules-m1 §9,
 * phase3-rules-m3 §4.5: `law`), ascending byte order.
 */
export const G2_STATE_TABLES = ['actor', 'balance', 'body', 'cell', 'law', 'ledger', 'market', 'npc', 'population', 'settlement', 'site', 'vital'] as const;
/**
 * Control tables of generator g2 version 10: g1's plus `belief`, `board` and `mind`
 * (phase1-rules-m3 §3, phase1-rules-m4 §3), `exp` and `muse` (phase2-rules-m1 §4, §9), `contract`
 * (phase3-rules-m1 §3.3), `org` and `proposal` (phase3-rules-m2 §4.5) and `def`, `finding`, `invention` and `know`
 * (phase3-rules-m3 §4.5), ascending byte order.
 */
export const G2_CONTROL_TABLES = [
  'authority',
  'belief',
  'board',
  'clock',
  'contract',
  'counters',
  'decision',
  'def',
  'exp',
  'finding',
  'inbox',
  'invention',
  'job',
  'know',
  'mind',
  'muse',
  'order',
  'org',
  'principal',
  'proposal',
  'rules',
] as const;

/** A state table of any generator. */
export type StateTable = (typeof STATE_TABLES)[number] | (typeof G2_STATE_TABLES)[number];
/** A control table of any generator. */
export type ControlTable = (typeof CONTROL_TABLES)[number] | (typeof G2_CONTROL_TABLES)[number];
export type TableName = StateTable | ControlTable;
export type Domain = 'state' | 'control';

/**
 * The tables of each domain of a world, chosen by its generator
 * (phase1-rules-m1 §9: "表集合 … 生成器ごとに定義"). Each list is in ascending
 * byte order of the table name; the hash tree (profile v2 §5) covers exactly
 * these tables, empty ones included.
 */
export type TableSet = {
  /** The generator family the set belongs to ("g1", "g2"). */
  readonly name: string;
  readonly state: readonly TableName[];
  readonly control: readonly TableName[];
};

/** A row is a C1 object; a key is a C1 string or array of strings. */
export type Row = { readonly [field: string]: CValue };
export type Key = string | readonly string[];

// ---------------------------------------------------------------------------
// Parameters (g1-params-v2) and environment
// ---------------------------------------------------------------------------

export type G1Limits = {
  readonly maxStages: string;
  readonly maxOpsPerStage: string;
  readonly maxSpanTicks: string;
  readonly maxCommandBytes: string;
  readonly rootBudget: string;
  readonly tickBudget: string;
  readonly maxLiveOrdersPerPrincipal: string;
  readonly maxAdmissionsPerPrincipalPerTick: string;
};

export type G1Params = {
  readonly schema: 'g1-params-v2';
  readonly width: string;
  readonly height: string;
  readonly resource: string;
  readonly balances: { readonly A: string; readonly B: string; readonly G: string };
  readonly lifespanEnd: string;
  readonly principals: { readonly [principalId: string]: readonly string[] };
  readonly limits: G1Limits;
};

/** Environment of a g1 world. */
export type Env = {
  readonly seed: string;
  readonly params: G1Params;
  readonly registry: RuleRegistry;
};

/** `laws` of `g2-params-v2` (phase1-rules-m1 §2, phase1-rules-m2 §2). */
export type G2Laws = {
  readonly fieldCap: string;
  readonly fieldGrowth: string;
  readonly timberCap: string;
  readonly timberGrowth: string;
  readonly oreMin: string;
  readonly oreSpan: string;
  readonly yieldField: string;
  readonly yieldWood: string;
  readonly yieldOre: string;
  readonly toolBonus: string;
  readonly toolLife: string;
  readonly growingSeasons: readonly string[];
  readonly hungerMax: string;
  /** phase1-rules-m2 §2: the half-width of the sight window (>= 1). */
  readonly sightRadius: string;
  /** phase1-rules-m2 §2: ticks between the stages of a mind order (>= 1). */
  readonly ticksPerStep: string;
  /** phase1-rules-m2 §2: ticks a resting NPC waits before thinking again (>= 1). */
  readonly restTicks: string;
  /** phase1-rules-m2 §2: fatigue recovered by the daily job (>= 0). */
  readonly fatigueRecovery: string;
  /** phase1-rules-m3 §2: the distance weight of the utilities (>= 0). */
  readonly stepCost: string;
  /** phase2-rules-m3 §2, §4: from this fatigue on, WORK and CRAFT fail EXHAUSTED (>= 1). */
  readonly fatigueMax: string;
};

/** The four traded resources (phase1-rules-m3 §2), each to an IntString. */
export type TradedAmounts = { readonly grain: string; readonly ore: string; readonly tools: string; readonly wood: string };

/** `market` of `g2-params-v3` to `-v5` (phase1-rules-m3 §2). */
export type G2Market = {
  readonly coin: string;
  readonly stock: TradedAmounts;
  readonly target: TradedAmounts;
  readonly price: TradedAmounts;
  readonly priceMin: string;
  readonly priceMax: string;
  readonly bidPerMille: string;
  readonly maxTradeQty: string;
};

/** `tax` of `g2-params-v5` (phase1-rules-m5 §2): due = head + coin × wealthPerMille div 1000. */
export type G2Tax = { readonly head: string; readonly wealthPerMille: string };

/** `population` of `g2-params-v4` and `-v5` (phase1-rules-m4 §2): the background population of every settlement. */
export type G2Population = {
  readonly start: string;
  /** The most people a settlement can hold (births and arrivals stop there). */
  readonly max: string;
  readonly grainPerMille: string;
  /** phase1-rules-m5 §4a: grain the population harvests from its settlement's fields, per mille of its count a day. */
  readonly workPerMille: string;
  /** phase1-rules-m5 §4b: tools worn out by the population's work, per mille of its count a day. */
  readonly toolWearPerMille: string;
  /** phase1-rules-m5 §4b: wood a birth needs (0: births need none). */
  readonly woodPerBirth: string;
  readonly birthPerMille: string;
  readonly birthEveryDays: string;
  readonly starveDays: string;
  readonly deathPerMille: string;
  readonly migrateDays: string;
  readonly migratePerMille: string;
};

/** `limits` of `g2-params-v6` (phase2-rules-m1 §2): g1's plus the tick budget of the NPCs' minds (§3). */
export type G2Limits = G1Limits & { readonly mindBudget: string };

/** `muse` of `g2-params-v6` (phase2-rules-m1 §2): the bodies of external Muses. */
/** The contract limits (phase3-rules-m1 §2). */
export type G2Contract = {
  /** 2 .. 16. */
  readonly maxParties: string;
  /** 1 .. 64. */
  readonly maxTerms: string;
  /** >= 1: the longest acceptance window, delivery time, pay delay and grant end, in ticks. */
  readonly maxTicks: string;
  /** >= 1: the most live (offered or active) contracts a principal's bodies may be party to. */
  readonly maxLivePerPrincipal: string;
};
export type G2Muse = {
  /** Ticks an incarnated body lives (body.end = born + lifespanTicks, >= 1). */
  readonly lifespanTicks: string;
  /** Chebyshev distance within which a SAY is heard (>= 0). */
  readonly hearRadius: string;
  /** The most bytes a SAY may carry (1 .. 4096). */
  readonly maxSpeechBytes: string;
  /** The largest maxRuns a routine may ask for (>= 1). */
  readonly maxRoutineRuns: string;
};

/** The research Parameters (phase3-rules-m3 §2). */
export type G2Research = {
  /** 0 .. 1000: the chance, per mille, that a (method, place kind) pair has a reaction. */
  readonly lawPerMille: string;
  /** 0 .. 1000: the largest loss of worth of a reaction, per mille. */
  readonly lawLossPerMille: string;
  /** 1 .. maxExperimentQty: the most of one material a reaction takes. */
  readonly maxLawQty: string;
  /** 1 .. contract.maxTicks: the ticks a proposal is reviewed for. */
  readonly reviewTicks: string;
  /** 0 .. contract.maxTicks: the further ticks per method step of a proposal. */
  readonly reviewPerStep: string;
};

/**
 * Parameters `g2-params-v10` (phase1-rules-m1 §2 … phase1-rules-m5 §2, phase2-rules-m1 §2, phase2-rules-m3 §2, phase2-rules-m4 §2,
 * phase3-rules-m1 §2, phase3-rules-m3 §2).
 */
export type G2Params = {
  readonly schema: 'g2-params-v10';
  readonly map: { readonly width: string; readonly height: string; readonly lattice: string };
  readonly calendar: { readonly ticksPerDay: string; readonly daysPerYear: string; readonly daysPerSeason: string };
  readonly settlements: { readonly count: string; readonly radius: string; readonly minSpacing: string };
  readonly npcsPerSettlement: string;
  readonly start: { readonly grain: string; readonly coin: string; readonly toolsEvery: string };
  readonly laws: G2Laws;
  readonly principals: { readonly [principalId: string]: readonly string[] };
  /** profile v2 §4.1 plus `mindBudget` (phase2-rules-m1 §2, §3). */
  readonly limits: G2Limits;
  readonly market: G2Market;
  /** the traded resources (phase1-rules-m3 §2) plus coin (phase2-rules-m4 §2) */
  readonly keep: TradedAmounts & { readonly coin: string };
  /** phase1-rules-m4 §2. */
  readonly population: G2Population;
  /** phase1-rules-m5 §2: the daily tax, a head amount plus a share of the coin held, per mille. */
  readonly tax: G2Tax;
  /** phase1-rules-m4 §2: cellsPerDay 0 switches the rumour off. */
  readonly rumour: { readonly cellsPerDay: string };
  /** phase2-rules-m1 §2. */
  readonly muse: G2Muse;
  /** phase3-rules-m1 §2. */
  readonly contract: G2Contract;
  /** phase3-rules-m3 §2. */
  readonly research: G2Research;
};

/** Environment of a g2 world. */
export type G2Env = {
  readonly seed: string;
  readonly params: G2Params;
  readonly registry: RuleRegistry;
};

/** Parameters of any implemented generator. */
export type WorldParams = G1Params | G2Params;
/** Environment of a world of any implemented generator. */
export type WorldEnv = Env | G2Env;

// ---------------------------------------------------------------------------
// Row shapes (profile §4.2, §6.4; phase1-rules-m1 §3)
// ---------------------------------------------------------------------------

/** g1 cells have no `terrain`; g2 cells do (phase1-rules-m1 §3.2). */
export type CellRow = { readonly x: string; readonly y: string; readonly terrain?: string; readonly passable: boolean };
/** Row of the g2 `site` table (phase1-rules-m1 §3.4), key "x,y". */
export type SiteRow = {
  readonly x: string;
  readonly y: string;
  readonly kind: string;
  readonly settlement: string;
  readonly stock: string;
  readonly asOfDay: string;
  /** g2 version 10 (phase3-rules-m3 §4.1): the quality of the place, 0 .. 9; never changes after Genesis. */
  readonly grade: string;
};
/** Row of the g2 `vital` table (phase1-rules-m1 §3.5, phase1-rules-m2 §3.3), key actorId (persons only). */
export type VitalRow = { readonly actorId: string; readonly fatigue: string; readonly hunger: string; readonly toolWear: string };
/** Row of the g2 `settlement` table (phase1-rules-m2 §3.1), key "s/k". */
export type SettlementRow = { readonly settlementId: string; readonly x: string; readonly y: string; readonly radius: string };
/** Personality values of an NPC, each 0..9 (phase1-rules-m2 §3.2). */
export type Traits = { readonly caution: string; readonly diligence: string; readonly thrift: string };
/** Row of the g2 `npc` table (phase1-rules-m2 §3.2), key actorId (persons only). */
export type NpcRow = {
  readonly actorId: string;
  readonly home: string;
  readonly controller: 'internal' | 'external';
  readonly traits: Traits;
};
/** Row of the g2 `market` table (phase1-rules-m3 §3), key settlementId: the ask prices. */
export type MarketRow = { readonly settlementId: string; readonly prices: TradedAmounts };
/** Row of the g2 `belief` control table (phase1-rules-m3 §3, §7.2), key [actorId, settlementId]. */
export type BeliefRow = {
  readonly actorId: string;
  readonly settlementId: string;
  readonly x: string;
  readonly y: string;
  readonly prices: TradedAmounts;
  /** The market's published depth when seen (phase1-rules-m3 §4): how much it could buy / sell. */
  readonly bidDepth: TradedAmounts;
  readonly askDepth: TradedAmounts;
  readonly seenAt: string;
};
/**
 * Row of the g2 `population` state table (phase1-rules-m4 §3), key settlementId:
 * the settlement's background population and its running totals.
 */
export type PopulationRow = {
  readonly settlementId: string;
  readonly count: string;
  readonly hungerDays: string;
  /** Births carried over, per mille (always < 1000 after a birth day). */
  readonly birthAcc: string;
  /** Tool wear carried over, per mille (≤ 999, phase1-rules-m5 §4b). */
  readonly toolAcc: string;
  readonly births: string;
  readonly deaths: string;
  readonly migratedIn: string;
  readonly migratedOut: string;
  /** People made into external bodies by `incarnate` (phase2-rules-m1 §5). */
  readonly incarnated: string;
};
/**
 * Row of the g2 `board` control table (phase1-rules-m4 §3, §7), key [host, about]:
 * what the rumour last brought to the market board of `host` about `about`.
 */
export type BoardRow = {
  readonly host: string;
  readonly about: string;
  readonly x: string;
  readonly y: string;
  readonly prices: TradedAmounts;
  readonly bidDepth: TradedAmounts;
  readonly askDepth: TradedAmounts;
  readonly seenAt: string;
};
/** A short trade intent (phase1-rules-m3 §7.5): sell `resource` at `to`, not elsewhere, until `untilTick`. */
export type TradeIntent = { readonly resource: string; readonly from: string; readonly to: string; readonly untilTick: string };
/**
 * Row of the g2 `mind` control table (phase1-rules-m2 §3.4), key actorId
 * (internal persons only). `intent` is the trade intent (phase1-rules-m3 §7.5);
 * `lastOrder` the id of the mind order created at the NPC's last think, read
 * and cleared at its next think (§7.2 "失敗からの学習").
 */
export type MindRow = { readonly actorId: string; readonly thinkAt: string; readonly intent: TradeIntent | null; readonly lastOrder: string | null };
/** Row of the g2 `ledger` table (phase1-rules-m1 §3.6), key resource. */
export type LedgerRow = {
  readonly resource: string;
  readonly genesis: string;
  /** `transform`: what APPLY made (phase3-rules-m3 §4.4). */
  readonly sources: { readonly craft: string; readonly harvest: string; readonly transform: string };
  /**
   * `build`: wood the background population builds homes with (phase1-rules-m5 §4b); 0 for every other resource.
   * `experiment`: what EXPERIMENT used up; `transform`: what APPLY took (phase3-rules-m3 §4.4).
   */
  readonly sinks: {
    readonly craft: string;
    readonly eat: string;
    readonly wear: string;
    readonly build: string;
    readonly experiment: string;
    readonly transform: string;
  };
};
export type ActorRow = {
  readonly actorId: string;
  readonly kind: string;
  readonly status: string;
  readonly capabilities: readonly string[];
};
export type BodyRow = {
  readonly actorId: string;
  readonly x: string;
  readonly y: string;
  readonly born: string;
  readonly end: string;
  /**
   * g2 only (phase2-rules-m3 §3.1): the first tick at which the body may do its next body op (MOVE, WORK,
   * CRAFT); absent in g1 worlds.
   */
  readonly readyTick?: string;
};
export type BalanceRow = { readonly actorId: string; readonly resource: string; readonly qty: string };

export type AuthorityRow = {
  readonly principalId: string;
  readonly actorId: string;
  readonly ops: readonly string[];
  readonly fromTick: string;
  readonly untilTick: string | null;
  readonly revision: string;
  /**
   * g2 version 9 (phase3-rules-m1 §3.2): the contract term that made the row (a delegation), or null for the
   * rows of Genesis and incarnation; absent in g1 worlds.
   */
  readonly grant?: AuthorityGrant | null;
};
/** Where a delegated authority row comes from (phase3-rules-m1 §3.2). */
export type AuthorityGrant = { readonly contract: string; readonly term: string };
export type ClockRow = { readonly id: 'clock'; readonly tick: string };
export type CountersRow = {
  readonly id: 'counters';
  readonly acceptSeq: string;
  readonly enqueueSeq: string;
  readonly deltaSeq: string;
  /** g2 only (phase2-rules-m1 §5): the number of incarnations so far; absent in g1 worlds. */
  readonly incarnations?: string;
};
export type RulesRow = {
  readonly id: 'rules';
  readonly gen: string;
  readonly rules: string;
  readonly params: string;
  readonly canon: string;
  readonly rng: string;
  readonly effectiveTick: string;
};

export type MoveOp = { readonly kind: 'MOVE'; readonly toX: string; readonly toY: string };
export type TransferOp = {
  readonly kind: 'TRANSFER';
  readonly to: string;
  readonly resource: string;
  readonly qty: string;
};
/** r3 only (phase1-rules-m1 §6): work the site "x,y" the actor stands on. */
export type WorkOp = { readonly kind: 'WORK'; readonly site: string };
/** r3 only (phase1-rules-m1 §6): make one tool at a settlement centre. */
export type CraftOp = { readonly kind: 'CRAFT'; readonly recipe: 'tools' };
/** r14 only (phase1-rules-m3 §5): sell to / buy from the market of the settlement the actor stands at. */
export type SellOp = { readonly kind: 'SELL'; readonly resource: string; readonly qty: string };
export type BuyOp = { readonly kind: 'BUY'; readonly resource: string; readonly qty: string };
/** r14 only (phase2-rules-m1 §6): speech, UTF-8 bytes in canonical Base64 (RFC 4648 §4, padded). */
export type SayOp = { readonly kind: 'SAY'; readonly textB64: string };
/** A bag (phase3-rules-m3 §3): material → quantity (IntString), non-empty. */
export type Bag = { readonly [material: string]: string };
/** r14 only (phase3-rules-m3 §6): look at the quality of the place the body stands on. */
export type AssayOp = { readonly kind: 'ASSAY' };
/** r14 only (phase3-rules-m3 §6): put a bag of materials through a method at the body's place. */
export type ExperimentOp = { readonly kind: 'EXPERIMENT'; readonly method: string; readonly inputs: Bag };
/** r14 only (phase3-rules-m3 §6): run a definition the body knows. */
export type ApplyOp = { readonly kind: 'APPLY'; readonly def: string };
/** Ops of every bundle; r2 admits MOVE and TRANSFER only (anything else is INVALID_DECLARATION). */
export type Op = MoveOp | TransferOp | WorkOp | CraftOp | SellOp | BuyOp | SayOp | AssayOp | ExperimentOp | ApplyOp;
export type Stage = { readonly after: string; readonly ops: readonly Op[] };

export type CommandV1 = {
  readonly schema: 'command-v1';
  readonly key: string;
  readonly actor: string;
  readonly expiresTick: string;
  readonly plan: readonly Stage[];
};
/**
 * `cancel-v2` (profile §6.2): names the command to stop by the key under which
 * the same principal had it accepted. Another principal's order cannot be named.
 */
export type CancelV2 = { readonly schema: 'cancel-v2'; readonly key: string; readonly targetKey: string };

/** An attention level of an experience item (phase2-rules-m1 §4.1). */
export type AttentionLevel = 'low' | 'notify' | 'wake';
/** A body's attention settings (phase2-rules-m1 §4.1); `hungerWake` is an IntString >= 1. */
export type Attention = {
  readonly daily: AttentionLevel;
  readonly heard: AttentionLevel;
  readonly hungerWake: string;
  readonly orderDone: AttentionLevel;
  readonly orderFailed: AttentionLevel;
  readonly routineStopped: AttentionLevel;
  /** phase3-rules-m1 §7: the level of every contract item. */
  readonly contract: AttentionLevel;
  /** phase3-rules-m2 §7: the level of every organisation item. */
  readonly org: AttentionLevel;
  /** phase3-rules-m3 §9: the level of every research item. */
  readonly research: AttentionLevel;
};
/** A routine as `config-v1` declares it (phase2-rules-m1 §7, phase2-rules-m3 §5.1). */
export type Routine = {
  readonly plan: readonly Stage[];
  readonly maxRuns: string;
  readonly untilTick: string;
  readonly stopIfHungerAtLeast: string;
  /** The least number of ticks from one run's order to the next (>= 1). */
  readonly everyTicks: string;
  /** Stop after this many failed runs in a row (1 .. maxRuns). */
  readonly stopAfterFailures: string;
};
/**
 * A routine as the `muse` row keeps it (phase2-rules-m3 §5.1): the declaration plus its runs, the failed runs
 * in a row, the tick of the last run's order and that order while its outcome is not yet counted.
 */
export type RoutineState = Routine & {
  readonly runs: string;
  readonly failures: string;
  readonly lastRunTick: string | null;
  readonly lastOrder: string | null;
};
/**
 * `config-v1` (phase2-rules-m1 §7): a body's owner sets its attention and/or its
 * routine (null stops it). At least one of the two is present.
 */
export type ConfigV1 = {
  readonly schema: 'config-v1';
  readonly key: string;
  readonly actor: string;
  readonly attention?: Attention;
  readonly routine?: Routine | null;
};
export type Payload = CommandV1 | CancelV2 | ConfigV1 | ContractV1 | AcceptV1 | FulfilV1 | RevokeV1 | WithdrawV1 | OrgEnvelope | ResearchEnvelope;

/** The kind of an inbox row (profile §6.4; phase2-rules-m1 §7; phase3-rules-m1 §4.1; phase3-rules-m2 §5.1). */
export type InboxKind =
  | 'command'
  | 'cancel'
  | 'config'
  | 'contract'
  | 'accept'
  | 'fulfil'
  | 'revoke'
  | 'withdraw'
  | 'org-found'
  | 'org-propose'
  | 'org-vote'
  | 'org-join'
  | 'org-leave'
  | 'org-decline'
  | 'invent'
  | 'forget';

// ---------------------------------------------------------------------------
// Organisations (phase3-rules-m2)
// ---------------------------------------------------------------------------

/** An organisation's charter (phase3-rules-m2 §4.3). */
export type OrgCharter = { readonly decision: 'head' | 'majority'; readonly votingTicks: string };
/** A member of an organisation, in the order they joined. */
export type OrgMember = { readonly actor: string; readonly joinedTick: string };
/** A standing payment of an organisation (phase3-rules-m2 §4.3, §6.5). */
export type Wage = {
  readonly wageId: string;
  readonly to: string;
  readonly resource: ContractResource;
  readonly qty: string;
  readonly everyTicks: string;
  readonly nextTick: string;
  readonly untilTick: string;
};
export type OrgStatus = 'founding' | 'active' | 'dissolved';
/** Row of the g2 `org` control table (phase3-rules-m2 §4.3), key orgId. */
export type OrgRow = {
  readonly orgId: string;
  readonly nameB64: string;
  readonly founder: string;
  readonly status: OrgStatus;
  readonly charter: OrgCharter;
  readonly head: string | null;
  readonly members: readonly OrgMember[];
  readonly invited: readonly string[];
  readonly wages: readonly Wage[];
  /** The next wageId (phase3-rules-m2 §12): "0" at founding, never reused. */
  readonly wageSeq: string;
  readonly createdTick: string | null;
  readonly endTick: string | null;
};
/** The body of an offer an organisation makes: contract-v1 without schema, key and actor (phase3-rules-m2 §5.3). */
export type ContractBody = { readonly parties: readonly string[]; readonly acceptBy: string; readonly terms: readonly Term[] };
/** What a proposal would do (phase3-rules-m2 §5.3). */
export type OrgAction =
  | { readonly kind: 'pay'; readonly to: string; readonly resource: ContractResource; readonly qty: string }
  | { readonly kind: 'admit'; readonly actor: string }
  | { readonly kind: 'expel'; readonly actor: string }
  | { readonly kind: 'wage'; readonly to: string; readonly resource: ContractResource; readonly qty: string; readonly everyTicks: string; readonly untilTick: string }
  | { readonly kind: 'stopWage'; readonly wageId: string }
  | { readonly kind: 'charter'; readonly decision: 'head' | 'majority'; readonly votingTicks: string }
  | { readonly kind: 'head'; readonly actor: string }
  | { readonly kind: 'dissolve' }
  | { readonly kind: 'offer'; readonly contract: ContractBody }
  | { readonly kind: 'accept'; readonly contract: string }
  | { readonly kind: 'fulfil'; readonly contract: string; readonly term: string }
  | { readonly kind: 'withdraw'; readonly contract: string };
export type ProposalStatus = 'open' | 'passed' | 'rejected' | 'executed' | 'failed';
/** Row of the g2 `proposal` control table (phase3-rules-m2 §4.4), key proposalId. */
export type ProposalRow = {
  readonly proposalId: string;
  readonly org: string;
  readonly proposer: string;
  readonly action: OrgAction;
  readonly openedTick: string;
  readonly closeTick: string;
  readonly status: ProposalStatus;
  readonly reason: string | null;
  readonly votes: { readonly [actorId: string]: 'yes' | 'no' };
  readonly passedTick: string | null;
};
/** The event of an organisation experience item (phase3-rules-m2 §7). */
export type OrgEvent =
  | 'invited'
  | 'proposed'
  | 'voted'
  | 'passed'
  | 'rejected'
  | 'executed'
  | 'failed'
  | 'joined'
  | 'left'
  | 'declined'
  | 'founded'
  | 'wagePaid'
  | 'wageUnpaid'
  | 'wageEnded'
  | 'dissolved';
/** `org-found-v1` (phase3-rules-m2 §5.2). */
export type OrgFoundV1 = { readonly schema: 'org-found-v1'; readonly key: string; readonly actor: string; readonly nameB64: string; readonly charter: OrgCharter };
/** `org-propose-v1` (phase3-rules-m2 §5.3). */
export type OrgProposeV1 = { readonly schema: 'org-propose-v1'; readonly key: string; readonly actor: string; readonly org: string; readonly action: OrgAction };
/** `org-vote-v1` (phase3-rules-m2 §5.4). */
export type OrgVoteV1 = { readonly schema: 'org-vote-v1'; readonly key: string; readonly actor: string; readonly proposal: string; readonly vote: 'yes' | 'no' };
/** `org-join-v1`, `org-leave-v1`, `org-decline-v1` (phase3-rules-m2 §5.5–§5.7). */
export type OrgJoinV1 = { readonly schema: 'org-join-v1'; readonly key: string; readonly actor: string; readonly org: string };
export type OrgLeaveV1 = { readonly schema: 'org-leave-v1'; readonly key: string; readonly actor: string; readonly org: string };
export type OrgDeclineV1 = { readonly schema: 'org-decline-v1'; readonly key: string; readonly actor: string; readonly org: string };
/** The envelopes of phase3-rules-m2 §5. */
export type OrgEnvelope = OrgFoundV1 | OrgProposeV1 | OrgVoteV1 | OrgJoinV1 | OrgLeaveV1 | OrgDeclineV1;

// ---------------------------------------------------------------------------
// Laws and inventions (phase3-rules-m3)
// ---------------------------------------------------------------------------

/** Row of the g2 `law` state table (phase3-rules-m3 §4.2), key [method, place]: a hidden reaction, fixed at Genesis. */
export type LawRow = { readonly method: string; readonly place: string; readonly inputs: Bag; readonly outputs: Bag; readonly minGrade: string };
/** Row of the g2 `finding` control table (phase3-rules-m3 §7.1), key [actorId, findingId]: a complete reaction a body observed. */
export type FindingRow = {
  readonly actorId: string;
  readonly findingId: string;
  readonly method: string;
  readonly place: string;
  readonly inputs: Bag;
  readonly outputs: Bag;
  readonly x: string;
  readonly y: string;
  readonly tick: string;
};
/** A step of a definition (phase3-rules-m3 §8.1): a method with its bags, or a definition used `times` times. */
export type DefStep =
  | { readonly kind: 'method'; readonly method: string; readonly inputs: Bag; readonly outputs: Bag }
  | { readonly kind: 'use'; readonly def: string; readonly times: string };
export type InventionStatus = 'reviewing' | 'accepted' | 'rejected' | 'abandoned';
/** A reason of a rejection (phase3-rules-m3 §8.2). */
export type ResearchReason = { readonly code: string; readonly step: string | null; readonly detail: CValue };
/** Row of the g2 `invention` control table (phase3-rules-m3 §7.2), key inventionId. */
export type InventionRow = {
  readonly inventionId: string;
  readonly actor: string;
  readonly nameB64: string;
  readonly place: string;
  readonly inputs: Bag;
  readonly outputs: Bag;
  readonly steps: readonly DefStep[];
  readonly openedTick: string;
  readonly decideTick: string;
  readonly status: InventionStatus;
  readonly reasons: readonly ResearchReason[];
  readonly def: string | null;
};
/** Row of the g2 `def` control table (phase3-rules-m3 §7.3), key defId: the ledger of inventions; never removed. */
export type DefRow = {
  readonly defId: string;
  readonly inventor: string;
  readonly nameB64: string;
  readonly place: string;
  readonly inputs: Bag;
  readonly outputs: Bag;
  readonly steps: readonly DefStep[];
  /** Every method of the expanded definition, without repeats, in byte order. */
  readonly methods: readonly string[];
  readonly flatSteps: string;
  readonly createdTick: string;
  readonly invention: string;
};
/** Row of the g2 `know` control table (phase3-rules-m3 §7.4), key [actorId, defId]. */
export type KnowRow = { readonly actorId: string; readonly defId: string; readonly tick: string; readonly via: 'invented' | 'taught'; readonly contract: string | null };
/** `invent-v1` (phase3-rules-m3 §8.1): a proposal of a definition. */
export type InventV1 = {
  readonly schema: 'invent-v1';
  readonly key: string;
  readonly actor: string;
  readonly nameB64: string;
  readonly place: string;
  readonly inputs: Bag;
  readonly outputs: Bag;
  readonly steps: readonly DefStep[];
};
/** `forget-v1` (phase3-rules-m3 §8.4): drop a known definition or a finding. */
export type ForgetV1 = { readonly schema: 'forget-v1'; readonly key: string; readonly actor: string; readonly def: string | null; readonly finding: string | null };
/** The envelopes of phase3-rules-m3 §8. */
export type ResearchEnvelope = InventV1 | ForgetV1;
/** The event of a research experience item (phase3-rules-m3 §9). */
export type ResearchEvent = 'assayed' | 'observed' | 'submitted' | 'accepted' | 'rejected';

// ---------------------------------------------------------------------------
// Contracts (phase3-rules-m1)
// ---------------------------------------------------------------------------

/** A resource of a contract term: coin, grain, ore, tools or wood (phase3-rules-m1 §4.1). */
export type ContractResource = 'coin' | 'grain' | 'ore' | 'tools' | 'wood';
/** A term of a contract (phase3-rules-m1 §4.2). */
export type Term =
  | { readonly kind: 'deposit'; readonly party: string; readonly resource: ContractResource; readonly qty: string }
  | { readonly kind: 'deliver'; readonly party: string; readonly resource: ContractResource; readonly qty: string; readonly within: string }
  | {
      readonly kind: 'pay';
      readonly to: string;
      readonly resource: ContractResource;
      readonly qty: string;
      readonly after: string;
      readonly onDelivery: string | null;
      /** phase3-rules-m1b §3: the deliver term whose breach makes this pay (collateral), or null. */
      readonly onBreach: string | null;
    }
  | { readonly kind: 'grant'; readonly from: string; readonly to: string; readonly ops: readonly string[]; readonly after: string; readonly until: string }
  | {
      readonly kind: 'teach';
      readonly from: string;
      readonly to: string;
      /** r14 (phase3-rules-m3 §10): the definition `from` teaches `to`. */
      readonly def: string;
      readonly after: string;
      /** What the definition must be, checked when the contract takes effect; null: not checked. */
      readonly spec: DefSpec | null;
    };
/** The visible part of a definition a teach term may promise (phase3-rules-m3 §10). */
export type DefSpec = { readonly place: string; readonly inputs: Bag; readonly outputs: Bag };
/** `contract-v1` (phase3-rules-m1 §4.2): an offer. */
export type ContractV1 = {
  readonly schema: 'contract-v1';
  readonly key: string;
  readonly actor: string;
  readonly parties: readonly string[];
  readonly acceptBy: string;
  readonly terms: readonly Term[];
};
/** `accept-v1` (phase3-rules-m1 §4.3). */
export type AcceptV1 = { readonly schema: 'accept-v1'; readonly key: string; readonly actor: string; readonly contract: string };
/** `fulfil-v1` (phase3-rules-m1 §4.4). */
export type FulfilV1 = { readonly schema: 'fulfil-v1'; readonly key: string; readonly actor: string; readonly contract: string; readonly term: string };
/** `revoke-v1` (phase3-rules-m1 §4.5). */
export type RevokeV1 = { readonly schema: 'revoke-v1'; readonly key: string; readonly actor: string; readonly contract: string; readonly term: string };
/** `withdraw-v1` (phase3-rules-m1 §4.6). */
export type WithdrawV1 = { readonly schema: 'withdraw-v1'; readonly key: string; readonly actor: string; readonly contract: string };
/** The envelopes of phase3-rules-m1 §4. */
export type ContractEnvelope = ContractV1 | AcceptV1 | FulfilV1 | RevokeV1 | WithdrawV1;
export type ContractStatus = 'offered' | 'active' | 'completed' | 'cancelled' | 'failed' | 'expired' | 'withdrawn';
/** The state of one term (phase3-rules-m1 §5.1). */
export type TermState = 'open' | 'done' | 'delivered' | 'breached' | 'void' | 'paid' | 'granted' | 'ended' | 'revoked' | 'taught';
/** A lot held in escrow (phase3-rules-m1 §5.2): what is left of one deposit or delivery. */
export type Lot = { readonly term: string; readonly party: string; readonly resource: ContractResource; readonly qty: string };
/** Row of the g2 `contract` control table (phase3-rules-m1 §3.3), key contractId. */
export type ContractRow = {
  readonly contractId: string;
  readonly proposer: string;
  readonly parties: readonly string[];
  readonly terms: readonly Term[];
  readonly acceptBy: string;
  readonly status: ContractStatus;
  readonly reason: string | null;
  readonly accepted: readonly string[];
  readonly activeTick: string | null;
  readonly endTick: string | null;
  readonly termState: readonly TermState[];
  readonly lots: readonly Lot[];
  readonly fulfil: readonly string[];
  readonly withdraw: readonly string[];
};
/** The event of a contract experience item (phase3-rules-m1 §7). */
export type ContractEvent =
  | 'offered'
  | 'accepted'
  | 'activated'
  | 'withdrawn'
  | 'expired'
  | 'cancelled'
  | 'failed'
  | 'paid'
  | 'void'
  | 'delivered'
  | 'breached'
  | 'granted'
  | 'revoked'
  | 'ended'
  | 'refunded'
  | 'fulfilFailed'
  | 'completed'
  | 'taught';

export type Issuer = readonly [principalId: string, key: string];

export type InboxRow = {
  readonly principalId: string;
  readonly key: string;
  readonly kind: InboxKind;
  readonly payloadDigest: string;
  /** Per-principal acceptance counter (profile §6.4 step 6); the only sequence number that is public. */
  readonly principalSeq: string;
  /** World-wide acceptance counter: internal, never public (profile §6.4, §8.3). */
  readonly acceptSeq: string;
  readonly eligibleTick: string;
  readonly body: Payload;
};

/** Row of the `principal` control table (profile §4.2): the principal's own acceptance counter. */
export type PrincipalRow = { readonly principalId: string; readonly seq: string };

export type OrderStatus = 'pending' | 'waiting' | 'completed' | 'failed' | 'expired' | 'cancelled';

export type OrderRow = {
  readonly orderId: string;
  readonly issuer: Issuer;
  readonly actorId: string;
  /** Mind and routine orders only (phase1-rules-m2 §5, phase2-rules-m1 §8): the plan lives on the order row, not in an inbox body. */
  readonly plan?: readonly Stage[];
  readonly pc: string;
  readonly stageCount: string;
  readonly status: OrderStatus;
  readonly reason: string | null;
  readonly expiresTick: string;
  readonly budgetUsed: string;
  readonly resultTick: string | null;
  readonly deltaSeqs: readonly string[];
};

export type JobOutcome = 'ok' | 'failed' | 'expired' | 'cancelled' | 'already_terminal' | 'not_available';

export type JobRow = {
  readonly jobId: string;
  readonly kind: 'stage' | 'cancel';
  readonly orderId: string;
  readonly stage: string | null;
  readonly issuer: Issuer;
  readonly dueTick: string;
  readonly enqueueSeq: string;
  readonly status: 'pending' | 'done' | 'cancelled';
  readonly outcome: JobOutcome | null;
};

/**
 * Row of the g2 `muse` control table (phase2-rules-m1 §4.1), key actorId: one per
 * externally controlled person — its owner, the last experience seq, its routine
 * and its attention settings.
 */
export type MuseRow = {
  readonly actorId: string;
  readonly owner: string;
  readonly expSeq: string;
  readonly routine: RoutineState | null;
  readonly attention: Attention;
};
/** The fields `append` gives every experience item (phase2-rules-m1 §4.2). */
export type ExpBase = { readonly actorId: string; readonly seq: string; readonly tick: string; readonly attention: AttentionLevel };
/** An experience item before `append` adds actorId, seq, tick and attention (phase2-rules-m1 §4.2). */
export type ExpItem =
  | { readonly kind: 'born'; readonly settlementId: string; readonly x: string; readonly y: string }
  | {
      readonly kind: 'order';
      /** The body the order moved (phase3-rules-m1b §5.1). */
      readonly actor: string;
      /** issuer[1] of a principal's order; null for a routine order. */
      readonly orderKey: string | null;
      readonly routine: boolean;
      readonly status: OrderStatus;
      readonly reason: string | null;
      readonly pc: string;
    }
  | { readonly kind: 'daily'; readonly ate: boolean; readonly hunger: string; readonly fatigue: string; readonly taxPaid: string }
  | { readonly kind: 'heard'; readonly speaker: string; readonly x: string; readonly y: string; readonly textB64: string }
  | { readonly kind: 'routineStopped'; readonly reason: string; readonly runs: string }
  | { readonly kind: 'contract'; readonly contract: string; readonly event: ContractEvent; readonly term: string | null; readonly detail: CValue }
  | { readonly kind: 'org'; readonly org: string; readonly event: OrgEvent; readonly proposal: string | null; readonly detail: CValue }
  | { readonly kind: 'research'; readonly event: ResearchEvent; readonly invention: string | null; readonly def: string | null; readonly detail: CValue };
/**
 * Row of the g2 `exp` control table (phase2-rules-m1 §4.2), key [actorId, seq]:
 * one experience item of an external body. Rows are only ever added.
 */
export type ExpRow = ExpBase & ExpItem;

/** Typed view of each table's rows. `decision` is defined by a later wave. */
export type TableRows = {
  readonly actor: ActorRow;
  readonly balance: BalanceRow;
  readonly body: BodyRow;
  readonly cell: CellRow;
  readonly ledger: LedgerRow;
  readonly market: MarketRow;
  readonly npc: NpcRow;
  readonly population: PopulationRow;
  readonly settlement: SettlementRow;
  readonly site: SiteRow;
  readonly vital: VitalRow;
  readonly authority: AuthorityRow;
  readonly belief: BeliefRow;
  readonly board: BoardRow;
  readonly mind: MindRow;
  readonly muse: MuseRow;
  readonly exp: ExpRow;
  readonly clock: ClockRow;
  readonly counters: CountersRow;
  readonly decision: Row;
  readonly inbox: InboxRow;
  readonly job: JobRow;
  readonly order: OrderRow;
  readonly principal: PrincipalRow;
  readonly rules: RulesRow;
  readonly contract: ContractRow;
  readonly org: OrgRow;
  readonly proposal: ProposalRow;
  readonly law: LawRow;
  readonly finding: FindingRow;
  readonly invention: InventionRow;
  readonly def: DefRow;
  readonly know: KnowRow;
};

// ---------------------------------------------------------------------------
// Records (profile §8)
// ---------------------------------------------------------------------------

/**
 * One change item (profile §8.0): `before` is the row before the change (null
 * when the row did not exist), `after` the row after it (null when it was
 * deleted). The reference point of `before` is the state just before the delta
 * (delta `changes`) or at the start of the commit (`control`, `stateChanges`).
 */
export type RowChange = {
  readonly table: TableName;
  readonly key: Key;
  readonly before: Row | null;
  readonly after: Row | null;
};

export type DeltaRecord = {
  readonly deltaSeq: string;
  readonly tick: string;
  readonly execIndex: string;
  readonly class: 'S' | 'V' | 'R';
  /**
   * Stage job: its jobId, orderId and stage. System job (phase1-rules-m1 §7, §9):
   * jobId "sys/…", orderId and stage null.
   */
  readonly cause: { readonly jobId: string; readonly orderId: string | null; readonly stage: string | null };
  readonly rules: string;
  readonly ops: readonly Op[];
  readonly changes: readonly RowChange[];
  readonly rng: readonly CValue[];
};

export type ExecutedEntry = {
  readonly jobId: string;
  readonly outcome: JobOutcome;
  readonly reason: string | null;
  readonly deltaSeq: string | null;
};

export type CommitKind = 'genesis' | 'accept' | 'tick' | 'rules' | 'decision' | 'incarnate';

export type CommitRecord = {
  readonly commitNo: string;
  readonly kind: CommitKind;
  readonly tickBefore: string;
  readonly tickAfter: string;
  readonly cutoff: string;
  readonly input: { readonly [field: string]: CValue } | null;
  readonly executed: readonly ExecutedEntry[];
  readonly deltas: readonly string[];
  readonly control: readonly RowChange[];
  readonly stateRoot: string;
  readonly controlRoot: string;
  readonly rules: string;
};

/**
 * One committed unit. `record`, `hash`, `prevHash` and `deltas` are the hashed
 * history. `stateChanges` / `controlChanges` are the net row changes of the
 * whole commit for the storage layer, in the change-item form of profile §8.0
 * (`before`: the row at the start of the commit, `after`: the final row;
 * unchanged rows omitted; table then C1(key) byte order). `controlChanges`
 * equals `record.control`; `stateChanges` is the net of all delta changes. For
 * a genesis commit they list every generated row with `before: null`, even
 * though `record.control` is empty by rule (profile §4.3).
 */
export type CommitBundle = {
  readonly record: CommitRecord;
  readonly hash: string;
  readonly prevHash: string;
  readonly deltas: readonly DeltaRecord[];
  readonly stateChanges: readonly RowChange[];
  readonly controlChanges: readonly RowChange[];
};

/** Head, without worldId (the engine adds world attribution; core does not know it). */
export type Head = {
  readonly commitNo: string;
  readonly tick: string;
  readonly lastAccept: string;
  readonly lastDelta: string;
  readonly enqueueSeq: string;
  readonly rules: string;
  readonly stateRoot: string;
  readonly controlRoot: string;
  readonly logHead: string;
};

// ---------------------------------------------------------------------------
// Receipts and transition results
// ---------------------------------------------------------------------------

export type ReceiptStatus =
  | 'accepted'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'deferred'
  /** config-v1: applied at acceptance (phase2-rules-m1 §7). */
  | 'applied';

/**
 * Public receipt (profile §8.3): what the requesting principal is told about
 * one of its own units. It carries no world-wide sequence number or internal
 * id (no acceptSeq, orderId, jobId, enqueueSeq or deltaSeq), so its content
 * does not depend on what other principals did.
 */
export type PublicReceipt = {
  readonly principalId: string;
  readonly key: string;
  readonly kind: InboxKind;
  readonly payloadDigest: string;
  readonly principalSeq: string;
  readonly eligibleTick: string;
  readonly status: ReceiptStatus;
  /** command: terminal reason of the order; cancel: null. */
  readonly reason: string | null;
  /** command: tick at which the order ended; cancel: null. */
  readonly resultTick: string | null;
  /** command only (null for cancel). */
  readonly pc: string | null;
  readonly stageCount: string | null;
  /** command: number of deltas the order produced so far (IntString); cancel: null. */
  readonly deltaCount: string | null;
  /** cancel: the key of the command it names; command: null. */
  readonly targetKey: string | null;
  /** cancel: outcome of the cancel job once processed (null while pending); command: null. */
  readonly outcome: JobOutcome | null;
};

/**
 * Developer-only receipt for `inspect` (profile §8.3 last line): the public
 * receipt plus the internal ids and world-wide sequence numbers. Never hand it
 * to a principal.
 */
export type InternalReceipt = PublicReceipt & {
  readonly acceptSeq: string;
  /** command: the order created by this command. cancel: the order resolved at acceptance. config: null. */
  readonly orderId: string | null;
  /** command: the order's current (or last) stage job; cancel: the cancel job. config: null. */
  readonly jobId: string | null;
  /** command: the deltaSeqs of the order; cancel: null. */
  readonly deltaSeqs: readonly string[] | null;
};

export type RejectCode = 'INVALID_DECLARATION' | 'NOT_AVAILABLE' | 'KEY_REUSED';

export type AcceptResult =
  | { readonly code: 'ACCEPTED'; readonly state: WorldState; readonly commit: CommitBundle; readonly receipt: PublicReceipt }
  | { readonly code: 'DUPLICATE'; readonly receipt: PublicReceipt }
  | { readonly code: RejectCode; readonly detail: string }
  | { readonly code: 'BUSY'; readonly retryAfterTick: string; readonly detail: string };

export type TickResult = { readonly state: WorldState; readonly commit: CommitBundle };

export type AcceptCode = AcceptResult['code'];

// ---------------------------------------------------------------------------
// Rule switching and decision adoption (profile §11)
// ---------------------------------------------------------------------------

export type SwitchRulesRejectCode = 'INVALID_DECLARATION' | 'UNSUPPORTED_VERSION' | 'NO_CHANGE' | 'NOT_QUIESCENT';

export type SwitchRulesResult =
  | { readonly code: 'RULES_SWITCHED'; readonly state: WorldState; readonly commit: CommitBundle }
  | { readonly code: SwitchRulesRejectCode; readonly detail: string };

export const DECISION_USES = ['exec-condition', 'npc-choice', 'precedent', 'nli', 'classification'] as const;
export const DECISION_RESULT_TYPES = ['boolean', 'choice', 'score', 'nli'] as const;
export const DECISION_STATUSES = ['resolved', 'abstained', 'needs_revision', 'unsupported', 'unavailable'] as const;
export const NLI_VALUES = ['entailment', 'neutral', 'contradiction'] as const;

export type DecisionUse = (typeof DECISION_USES)[number];
export type DecisionResultType = (typeof DECISION_RESULT_TYPES)[number];
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

/** `request` part of a `decision-adoption-v1` envelope. */
export type DecisionRequestV1 = {
  readonly schemaVersion: '1';
  readonly worldId: string;
  readonly requestId: string;
  readonly use: DecisionUse;
  readonly role: string;
  readonly subject: string;
  readonly observedTick: string;
  readonly input: CValue;
  readonly inputDigest: string;
  readonly allowedResultType: DecisionResultType;
  readonly deadlineTick: string;
};

/** `result` part of a `decision-adoption-v1` envelope. */
export type DecisionResultV1 = {
  readonly worldId: string;
  readonly requestId: string;
  readonly inputDigest: string;
  readonly providerId: string;
  readonly providerVersion: string;
  readonly policyVersion: string;
  readonly status: DecisionStatus;
  readonly resultType: DecisionResultType;
  readonly value: CValue;
  readonly evidenceRefs: readonly string[];
};

export type DecisionAdoptionV1 = {
  readonly schema: 'decision-adoption-v1';
  readonly request: DecisionRequestV1;
  readonly result: DecisionResultV1;
};

/** Row of the `decision` table (primary key `requestId`). */
export type DecisionRow = {
  readonly requestId: string;
  readonly use: DecisionUse;
  readonly role: string;
  readonly subject: string;
  readonly inputDigest: string;
  readonly resultType: DecisionResultType;
  readonly providerId: string;
  readonly providerVersion: string;
  readonly policyVersion: string;
  readonly value: CValue;
  readonly evidenceRefs: readonly string[];
  readonly observedTick: string;
  readonly deadlineTick: string;
  readonly adoptedAtTick: string;
};

// ---------------------------------------------------------------------------
// Incarnation (phase2-rules-m1 §5)
// ---------------------------------------------------------------------------

export type IncarnateRejectCode = 'INVALID_DECLARATION' | 'NOT_AVAILABLE' | 'ALREADY_INCARNATE' | 'NO_POPULATION';

export type IncarnateResult =
  | {
      readonly code: 'INCARNATED';
      readonly state: WorldState;
      readonly commit: CommitBundle;
      /** The new body's actor id ("m/" + n): internal, never shown to another principal. */
      readonly actorId: string;
    }
  | { readonly code: IncarnateRejectCode; readonly detail: string };

export type AdoptRejectCode =
  | 'INVALID_DECLARATION'
  | 'NOT_AVAILABLE'
  | 'DECISION_MISMATCH'
  | 'DUPLICATE'
  | 'NOT_ADOPTABLE'
  | 'EXPIRED';

export type AdoptResult =
  | { readonly code: 'ADOPTED'; readonly state: WorldState; readonly commit: CommitBundle }
  | { readonly code: AdoptRejectCode; readonly detail: string };
