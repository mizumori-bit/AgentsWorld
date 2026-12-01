import type { CValue } from '@mw/canon';
import type { RuleRegistry } from './registry.ts';
import type { WorldState } from './state.ts';

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export const STATE_TABLES = ['actor', 'balance', 'body', 'cell'] as const;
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

export type StateTable = (typeof STATE_TABLES)[number];
export type ControlTable = (typeof CONTROL_TABLES)[number];
export type TableName = StateTable | ControlTable;
export type Domain = 'state' | 'control';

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

export type Env = {
  readonly seed: string;
  readonly params: G1Params;
  readonly registry: RuleRegistry;
};

// ---------------------------------------------------------------------------
// Row shapes (profile §4.2, §6.4)
// ---------------------------------------------------------------------------

export type CellRow = { readonly x: string; readonly y: string; readonly passable: boolean };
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
};
export type BalanceRow = { readonly actorId: string; readonly resource: string; readonly qty: string };

export type AuthorityRow = {
  readonly principalId: string;
  readonly actorId: string;
  readonly ops: readonly string[];
  readonly fromTick: string;
  readonly untilTick: string | null;
  readonly revision: string;
};
export type ClockRow = { readonly id: 'clock'; readonly tick: string };
export type CountersRow = {
  readonly id: 'counters';
  readonly acceptSeq: string;
  readonly enqueueSeq: string;
  readonly deltaSeq: string;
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
export type Op = MoveOp | TransferOp;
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
export type Payload = CommandV1 | CancelV2;

export type Issuer = readonly [principalId: string, key: string];

export type InboxRow = {
  readonly principalId: string;
  readonly key: string;
  readonly kind: 'command' | 'cancel';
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

/** Typed view of each table's rows. `decision` is defined by a later wave. */
export type TableRows = {
  readonly actor: ActorRow;
  readonly balance: BalanceRow;
  readonly body: BodyRow;
  readonly cell: CellRow;
  readonly authority: AuthorityRow;
  readonly clock: ClockRow;
  readonly counters: CountersRow;
  readonly decision: Row;
  readonly inbox: InboxRow;
  readonly job: JobRow;
  readonly order: OrderRow;
  readonly principal: PrincipalRow;
  readonly rules: RulesRow;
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
  readonly cause: { readonly jobId: string; readonly orderId: string; readonly stage: string };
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

export type CommitKind = 'genesis' | 'accept' | 'tick' | 'rules' | 'decision';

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
  | 'deferred';

/**
 * Public receipt (profile §8.3): what the requesting principal is told about
 * one of its own units. It carries no world-wide sequence number or internal
 * id (no acceptSeq, orderId, jobId, enqueueSeq or deltaSeq), so its content
 * does not depend on what other principals did.
 */
export type PublicReceipt = {
  readonly principalId: string;
  readonly key: string;
  readonly kind: 'command' | 'cancel';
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
  /** command: the order created by this command. cancel: the order resolved at acceptance. */
  readonly orderId: string;
  /** command: the order's current (or last) stage job; cancel: the cancel job. */
  readonly jobId: string;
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
