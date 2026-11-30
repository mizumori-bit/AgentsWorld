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
// Parameters (g1-params-v1) and environment
// ---------------------------------------------------------------------------

export type G1Limits = {
  readonly maxStages: string;
  readonly maxOpsPerStage: string;
  readonly maxSpanTicks: string;
  readonly maxCommandBytes: string;
  readonly rootBudget: string;
  readonly tickBudget: string;
  readonly maxLiveOrdersWorld: string;
  readonly maxLiveOrdersPerPrincipal: string;
  readonly maxAdmissionsPerTick: string;
};

export type G1Params = {
  readonly schema: 'g1-params-v1';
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
export type CancelV1 = { readonly schema: 'cancel-v1'; readonly key: string; readonly orderId: string };
export type Payload = CommandV1 | CancelV1;

export type Issuer = readonly [principalId: string, key: string];

export type InboxRow = {
  readonly principalId: string;
  readonly key: string;
  readonly kind: 'command' | 'cancel';
  readonly payloadDigest: string;
  readonly acceptSeq: string;
  readonly eligibleTick: string;
  readonly body: Payload;
};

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
  readonly rules: RulesRow;
};

// ---------------------------------------------------------------------------
// Records (profile §8)
// ---------------------------------------------------------------------------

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
 * commit (first before, final after) for the storage layer; for a genesis
 * commit they list every generated row with `before: null`, even though
 * `record.control` is empty by rule (profile §4.3).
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

export type Receipt = {
  readonly principalId: string;
  readonly key: string;
  readonly kind: 'command' | 'cancel';
  readonly payloadDigest: string;
  readonly acceptSeq: string;
  readonly eligibleTick: string;
  readonly status: ReceiptStatus;
  /** Terminal reason of the order (command), null otherwise. */
  readonly reason: string | null;
  readonly resultTick: string | null;
  /** command: the order created by this command. cancel: the targeted order. */
  readonly orderId: string;
  /** command only (null for cancel). */
  readonly pc: string | null;
  readonly stageCount: string | null;
  readonly deltaSeqs: readonly string[] | null;
  /** cancel only: outcome of the cancel job once processed (null for command or while pending). */
  readonly outcome: JobOutcome | null;
};

export type RejectCode = 'INVALID_DECLARATION' | 'NOT_AVAILABLE' | 'KEY_REUSED';

export type AcceptResult =
  | { readonly code: 'ACCEPTED'; readonly state: WorldState; readonly commit: CommitBundle; readonly receipt: Receipt }
  | { readonly code: 'DUPLICATE'; readonly receipt: Receipt }
  | { readonly code: RejectCode; readonly detail: string }
  | { readonly code: 'BUSY'; readonly retryAfterTick: string; readonly detail: string };

export type TickResult = { readonly state: WorldState; readonly commit: CommitBundle };

export type AcceptCode = AcceptResult['code'];
