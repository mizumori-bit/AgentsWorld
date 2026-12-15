// The Muse gateway (phase2-gateway): the tools an external Muse uses to live in the world through
// its own body. It holds no world rules: the world changes only through the world's own accept path
// (the engine or the request port), and the gateway only decides who is asking.
//
// Every tool except `register` takes the principal from the Bearer token — never from the
// arguments — and answers under the principal-facing rule of profile v2 §8.3: the current tick, the
// principal's own body, its own public receipts, fixed refusal texts; no Head field, no internal id,
// nothing that depends on what other principals did.
import { createHash } from 'node:crypto';
import { canonicalize, isId, isWellFormedUnicode, parseStrict } from '@mw/canon';
import { PLACE_KINDS, TERRAIN_LETTER, contractIdOf, inventionIdOf, orgIdOf, proposalIdOf } from '@mw/core';
import type { DefStep, DefinitionView, InventionRow, KnowledgeView, ProposalRow } from '@mw/core';
import type { ViewCell } from '@mw/core';
import { DEFAULT_DECIDED_PAGE, MAX_DECIDED_PAGE } from '@mw/engine';
import type { AcceptResponse, PerceptionResponse } from '@mw/engine';
import { McpServer, createMcpHandler, fromJsonSchema } from '@modelcontextprotocol/server';
import type { CallToolResult, JsonSchemaType, McpHttpHandler } from '@modelcontextprotocol/server';
import { CursorCodec } from './cursor.ts';
import type { LinkFailure, WorldLink } from './link.ts';
import { RULE_TOPICS, rulesText } from './rules.ts';
import { NO_SIGHT, WorldSight } from './sight.ts';
import type { Sight } from './sight.ts';
import type { RuleTopic } from './rules.ts';
import { secretHash } from './store.ts';
import type { GatewayStore } from './store.ts';

export type GatewayClock = { readonly nowMs: () => number };
export const systemGatewayClock: GatewayClock = { nowMs: () => Date.now() };

/** Requests per token per minute (phase2-gateway §4). */
export type GatewayLimits = { readonly readsPerMinute: number; readonly writesPerMinute: number };
export const DEFAULT_GATEWAY_LIMITS: GatewayLimits = { readsPerMinute: 120, writesPerMinute: 30 };

/** Every tool answer: a JSON object with `code` and `retryable` (profile §9), values as strings. */
export type ToolResult = { readonly code: string; readonly retryable: boolean; readonly [field: string]: unknown };

export type ToolName =
  | 'register'
  | 'get_self'
  | 'observe'
  | 'act'
  | 'cancel'
  | 'rules'
  | 'poll'
  | 'get_experience'
  | 'say'
  | 'set_routine'
  | 'set_attention'
  | 'offer_contract'
  | 'accept_contract'
  | 'fulfil'
  | 'revoke_grant'
  | 'withdraw_contract'
  | 'get_contract'
  | 'list_contracts'
  | 'found_org'
  | 'propose'
  | 'vote'
  | 'join_org'
  | 'leave_org'
  | 'decline_org'
  | 'get_org'
  | 'list_orgs'
  | 'get_proposal'
  | 'invent'
  | 'get_research'
  | 'get_definition'
  | 'get_invention'
  | 'forget';
type Bucket = 'read' | 'write' | null;

/** Items per poll / get_experience call: the most, and the default of poll. */
export const MAX_POLL = 200;
export const DEFAULT_POLL = 50;

/** No token, or one that is not ours. The Muse has to register (again). */
export const UNAUTHORIZED: ToolResult = Object.freeze({ code: 'UNAUTHORIZED', retryable: false });
/** A registered Muse without a body (yet): the operator has not incarnated it, or its body is gone. */
export const NOT_INCARNATE: ToolResult = Object.freeze({ code: 'NOT_INCARNATE', retryable: true });
const NOT_AVAILABLE: ToolResult = Object.freeze({ code: 'NOT_AVAILABLE', retryable: false });
const UNAVAILABLE: ToolResult = Object.freeze({ code: 'UNAVAILABLE', retryable: true });

/** Codes that are not failures of the call. */
const SUCCESS = new Set(['OK', 'ACCEPTED', 'DUPLICATE']);

type ToolSpec = {
  readonly name: ToolName;
  readonly bucket: Bucket;
  readonly title: string;
  readonly description: string;
  readonly input: JsonSchemaType;
  readonly readOnly: boolean;
};

const BODY_INPUT = (field: string, what: string): JsonSchemaType => ({
  type: 'object',
  properties: {
    [field]: {
      description: `The ${what} body: its exact JSON text (recommended: a re-send must be byte-identical), or the JSON object itself (sent in canonical form). All numbers are decimal strings.`,
      anyOf: [{ type: 'string' }, { type: 'object' }],
    },
  },
  required: [field],
  additionalProperties: false,
});

const EMPTY_INPUT: JsonSchemaType = { type: 'object', properties: {}, additionalProperties: false };

/** A decimal number argument: a decimal string or a non-negative JSON integer. */
const NUMBER_ARG: JsonSchemaType = { anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] };
const KEY_ARG: JsonSchemaType = { type: 'string', description: 'A new key for this intention (an Id). Re-sending the same arguments under the same key is safe.' };
const CONTRACT_ARG: JsonSchemaType = { type: 'string', description: 'The contract id (c/…), as offer_contract answered or the offered item named it.' };
const ALLOW_GRANT_ARG: JsonSchemaType = {
  type: 'boolean',
  description: 'true only if you mean to hand over your own body: a contract with a grant from your body is refused without it.',
};

/** The input of a tool that sends one contract envelope for the Muse's own body. */
const contractInput = (extra: Record<string, JsonSchemaType>, required: readonly string[]): JsonSchemaType => ({
  type: 'object',
  properties: { key: KEY_ARG, ...extra },
  required: ['key', ...required],
  additionalProperties: false,
});

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'register',
    bucket: null,
    title: 'Register',
    description:
      'Exchange the one-time registration code the operator gave you for your Bearer token. The token is shown only in this answer: keep it, and send it as "Authorization: Bearer <token>" on every later call.',
    input: { type: 'object', properties: { code: { type: 'string', description: 'The one-time registration code.' } }, required: ['code'], additionalProperties: false },
    readOnly: false,
  },
  {
    name: 'get_self',
    bucket: 'read',
    title: 'Get self',
    description: 'Your own body now: actorId, position, holdings, hunger / fatigue / toolWear, home, lifespan, and the receipts of your live orders.',
    input: EMPTY_INPUT,
    readOnly: true,
  },
  {
    name: 'observe',
    bucket: 'read',
    title: 'Observe',
    description:
      "What your body perceives now: the cells and sites within sight, the settlement centres, their markets' prices and depth, their rumour boards, " +
      'and the other people within sight (bodies). Only what your body can see. Pass {"map": true} to get the whole map terrain too. ' +
      'Pass {"actor": "<actorId>"} to see through a body delegated to you, while the grant is in force.',
    input: {
      type: 'object',
      properties: {
        map: { type: 'boolean', description: 'Also return the whole map (terrain and passability of every cell). Default false.' },
        actor: { type: 'string', description: 'A body delegated to you (default: your own body).' },
      },
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'act',
    bucket: 'write',
    title: 'Act',
    description:
      'Give a body a command (a command-v1 body; see rules topic "commands"): your own body, or a body whose owner granted you command (rules topic "contracts") — its actorId goes in "actor". ' +
      'The ops: MOVE, WORK, CRAFT, SELL, BUY, TRANSFER and SAY (rules topic "actions"); ASSAY {"kind":"ASSAY"}, EXPERIMENT {"kind":"EXPERIMENT","method","inputs"} and APPLY {"kind":"APPLY","def"} study and use the laws of this world (rules topic "research"). ' +
      'Idempotent by key: re-sending the same body returns the same receipt and never acts twice.',
    input: BODY_INPUT('command', 'command-v1'),
    readOnly: false,
  },
  {
    name: 'cancel',
    bucket: 'write',
    title: 'Cancel',
    description: 'Cancel one of your own commands by its key (a cancel-v2 body), also one you gave a body delegated to you (that needs the cancel grant). Idempotent by key.',
    input: BODY_INPUT('cancel', 'cancel-v2'),
    readOnly: false,
  },
  {
    name: 'rules',
    bucket: 'read',
    title: 'Rules',
    description: `The laws of this world and how to act in it, with this world's numbers. Topics: ${RULE_TOPICS.join(', ')}.`,
    input: { type: 'object', properties: { topic: { type: 'string', enum: [...RULE_TOPICS] } }, additionalProperties: false },
    readOnly: true,
  },
  {
    name: 'poll',
    bucket: 'read',
    title: 'Poll experience',
    description:
      'What your body experienced since you last read: the end of each of its orders, its daily meals, what it heard, a routine that stopped — in order, at most `max` items. ' +
      'Pass the `cursor` of the previous answer to continue exactly where it left off (re-sending a poll with the same cursor gives the same items: nothing is lost or repeated). ' +
      'Without a cursor it starts after the last cursor you sent, so items whose answer you may have lost come again (tell them apart by seq). ' +
      'The answer says how many unread `wake` items remain and when to poll again (pollAfterMs).',
    input: {
      type: 'object',
      properties: {
        cursor: { type: 'string', description: 'The opaque cursor of your previous poll.' },
        max: { anyOf: [{ type: 'integer', minimum: 1, maximum: MAX_POLL }, { type: 'string' }], description: `At most this many items (1 … ${String(MAX_POLL)}, default ${String(DEFAULT_POLL)}).` },
      },
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'get_experience',
    bucket: 'read',
    title: 'Get experience',
    description: `Experience items of your body by seq, from … to (at most ${String(MAX_POLL)} per call). \`actor\` picks one of your earlier bodies; default: your body now.`,
    input: {
      type: 'object',
      properties: {
        from: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] },
        to: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] },
        actor: { type: 'string' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'say',
    bucket: 'write',
    title: 'Say',
    description: 'Your body speaks `text` (UTF-8) where it stands; bodies within hearing range hear it. Idempotent by `key`, like a command.',
    input: { type: 'object', properties: { text: { type: 'string' }, key: { type: 'string' } }, required: ['text', 'key'], additionalProperties: false },
    readOnly: false,
  },
  {
    name: 'set_routine',
    bucket: 'write',
    title: 'Set routine',
    description:
      'What your body repeats while you are away: {"plan":[stages as in a command],"maxRuns":"n","untilTick":"t","stopIfHungerAtLeast":"h","everyTicks":"e","stopAfterFailures":"f"} (all six required) — or null to stop it. ' +
      'Your body runs the plan again when it has no live order and at least everyTicks ticks have passed since the last run; it stops after stopAfterFailures failed runs in a row (FAILING), at maxRuns, at untilTick, or at the hunger limit, and you get a routineStopped item. ' +
      'Run items are at most notify; the stop is what wakes you. Idempotent by `key`.',
    input: {
      type: 'object',
      properties: { key: { type: 'string' }, routine: { anyOf: [{ type: 'object' }, { type: 'null' }] } },
      required: ['key', 'routine'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'set_attention',
    bucket: 'write',
    title: 'Set attention',
    description:
      'How much each kind of experience matters to you: {"daily","heard","orderDone","orderFailed","routineStopped","contract","org","research": "low" | "notify" | "wake", "hungerWake": "n"} (all nine). ' +
      'A daily item is "wake" whenever hunger reaches hungerWake. Idempotent by `key`.',
    input: { type: 'object', properties: { key: { type: 'string' }, attention: { type: 'object' } }, required: ['key', 'attention'], additionalProperties: false },
    readOnly: false,
  },
  {
    name: 'offer_contract',
    bucket: 'write',
    title: 'Offer a contract',
    description:
      'Offer a contract from your body to the other parties (rules topic "contracts"): parties (actorIds, yours among them), acceptBy (the last tick to accept), and terms — ' +
      'deposit {party, resource, qty}, deliver {party, resource, qty, within}, pay {to, resource, qty, after, onDelivery, onBreach}, grant {from, to, ops (cancel, command, work), after, until}, ' +
      'teach {from, to, def, after, spec} (from teaches to a definition it knows; spec null, or {place, inputs, outputs} the definition must have; checked when it takes effect, rules topic "research"); times count from when it takes effect. ' +
      'It takes effect when every party has accepted and the deposits are there. The answer names the contract id ("contract"): the other parties get it in an "offered" item. ' +
      'A grant from your own body hands it over: such an offer is refused unless you add "allowGrant": true. Idempotent by key.',
    input: contractInput(
      {
        parties: { type: 'array', items: { type: 'string' } },
        acceptBy: NUMBER_ARG,
        terms: { type: 'array', items: { type: 'object' } },
        allowGrant: ALLOW_GRANT_ARG,
      },
      ['parties', 'acceptBy', 'terms'],
    ),
    readOnly: false,
  },
  {
    name: 'accept_contract',
    bucket: 'write',
    title: 'Accept a contract',
    description:
      'Accept a contract offered to your body (by acceptBy). Read it first with get_contract: accepting binds your body to every term. ' +
      'If it grants someone command over your body, it is refused unless you add "allowGrant": true. Idempotent by key.',
    input: contractInput({ contract: CONTRACT_ARG, allowGrant: ALLOW_GRANT_ARG }, ['contract']),
    readOnly: false,
  },
  {
    name: 'fulfil',
    bucket: 'write',
    title: 'Fulfil a delivery',
    description: 'Deliver what a "deliver" term of an active contract asks of your body (term: its number, from 0): the goods go into escrow at the next tick, and the payments due on that delivery are made. Idempotent by key.',
    input: contractInput({ contract: CONTRACT_ARG, term: NUMBER_ARG }, ['contract', 'term']),
    readOnly: false,
  },
  {
    name: 'revoke_grant',
    bucket: 'write',
    title: 'Revoke a grant',
    description: 'Take back a "grant" term that gave someone command over your body (term: its number): the delegation ends at the next tick. You can always do this. Idempotent by key.',
    input: contractInput({ contract: CONTRACT_ARG, term: NUMBER_ARG }, ['contract', 'term']),
    readOnly: false,
  },
  {
    name: 'withdraw_contract',
    bucket: 'write',
    title: 'Withdraw from a contract',
    description: 'Withdraw your body from a contract: an offered one ends at once; an active one is cancelled (everything in escrow returned) once every party has withdrawn. Idempotent by key.',
    input: contractInput({ contract: CONTRACT_ARG }, ['contract']),
    readOnly: false,
  },
  {
    name: 'get_contract',
    bucket: 'read',
    title: 'Get a contract',
    description: 'One contract your body is party to: its parties, terms and the state of each term, what is held in escrow, and its status. Anything else answers NOT_AVAILABLE.',
    input: { type: 'object', properties: { contract: CONTRACT_ARG }, required: ['contract'], additionalProperties: false },
    readOnly: true,
  },
  {
    name: 'list_contracts',
    bucket: 'read',
    title: 'List contracts',
    description: 'The contracts your bodies are party to: those offered or active, and those that ended within the last day.',
    input: EMPTY_INPUT,
    readOnly: true,
  },
  {
    name: 'found_org',
    bucket: 'write',
    title: 'Found an organisation',
    description:
      'Found an organisation (rules topic "orgs"): a name (text) and a charter {"decision":"head"|"majority","votingTicks":"n"}. Your body becomes its founder, head and only member; it becomes active at the next tick. ' +
      'The answer names its id ("org"). Idempotent by key.',
    input: contractInput(
      {
        name: { type: 'string' },
        charter: { type: 'object', properties: { decision: { type: 'string', enum: ['head', 'majority'] }, votingTicks: NUMBER_ARG }, required: ['decision', 'votingTicks'], additionalProperties: false },
      },
      ['name', 'charter'],
    ),
    readOnly: false,
  },
  {
    name: 'propose',
    bucket: 'write',
    title: 'Propose',
    description:
      'Propose an action to an organisation you are a member of: pay, admit, expel, wage, stopWage, charter, head, dissolve, offer, accept, fulfil or withdraw (rules topic "orgs"). Your vote is yes; the members decide by the charter, by the deadline. ' +
      'The answer names the proposal ("proposal"). An offer that grants your own body needs "allowGrant": true. Idempotent by key.',
    input: contractInput({ org: { type: 'string' }, action: { type: 'object' }, allowGrant: ALLOW_GRANT_ARG }, ['org', 'action']),
    readOnly: false,
  },
  {
    name: 'vote',
    bucket: 'write',
    title: 'Vote',
    description: 'Vote "yes" or "no" on an open proposal of your organisation, once. Idempotent by key.',
    input: contractInput({ proposal: { type: 'string' }, vote: { type: 'string', enum: ['yes', 'no'] } }, ['proposal', 'vote']),
    readOnly: false,
  },
  {
    name: 'join_org',
    bucket: 'write',
    title: 'Join an organisation',
    description: 'Join an organisation that invited your body (an "invited" item). Idempotent by key.',
    input: contractInput({ org: { type: 'string' } }, ['org']),
    readOnly: false,
  },
  {
    name: 'leave_org',
    bucket: 'write',
    title: 'Leave an organisation',
    description: 'Leave an organisation; always allowed. What you put into its treasury stays there. Idempotent by key.',
    input: contractInput({ org: { type: 'string' } }, ['org']),
    readOnly: false,
  },
  {
    name: 'decline_org',
    bucket: 'write',
    title: 'Decline an invitation',
    description: 'Turn down an invitation of your body to an organisation. Idempotent by key.',
    input: contractInput({ org: { type: 'string' } }, ['org']),
    readOnly: false,
  },
  {
    name: 'get_org',
    bucket: 'read',
    title: 'Get an organisation',
    description: 'An organisation your body is a member of: its name, charter, head, members, invitations and wages, its treasury, and its proposals (open, passed, or decided within the last day). Anything else answers NOT_AVAILABLE.',
    input: { type: 'object', properties: { org: { type: 'string' } }, required: ['org'], additionalProperties: false },
    readOnly: true,
  },
  {
    name: 'list_orgs',
    bucket: 'read',
    title: 'List organisations',
    description: 'The organisations your bodies are members of (or that ended within the last day), and the invitations waiting for your bodies.',
    input: EMPTY_INPUT,
    readOnly: true,
  },
  {
    name: 'get_proposal',
    bucket: 'read',
    title: 'Get a proposal',
    description: 'One proposal of your organisation: its action, votes, deadline and status (for a carried-out offer, also the contract id). Anything else answers NOT_AVAILABLE.',
    input: { type: 'object', properties: { proposal: { type: 'string' } }, required: ['proposal'], additionalProperties: false },
    readOnly: true,
  },
  {
    name: 'invent',
    bucket: 'write',
    title: 'Propose an invention',
    description:
      'Propose a definition for your body (rules topic "research"): a name (text), the kind of place it works at (centre, field, mine or woodlot), its inputs and outputs (materials to decimal strings), and its steps in order — ' +
      '{"kind":"method","method","inputs","outputs"} exactly as one of your body\'s complete experiments at that kind of place observed it, or {"kind":"use","def","times"} of a definition your body knows. ' +
      'It is reviewed at its decideTick (in the "submitted" item) against what your body has found and knows then: an "accepted" item names the new definition (use it with APPLY), a "rejected" item gives the reasons. ' +
      'The answer names the proposal ("invention"). Idempotent by key.',
    input: contractInput(
      {
        name: { type: 'string', description: 'The name of the definition (text, at most 64 bytes of UTF-8).' },
        place: { type: 'string', enum: [...PLACE_KINDS] },
        inputs: { type: 'object', description: 'What one APPLY takes, e.g. {"grain":"2","ore":"1"}.' },
        outputs: { type: 'object', description: 'What one APPLY makes.' },
        steps: { type: 'array', items: { type: 'object' } },
      },
      ['name', 'place', 'inputs', 'outputs', 'steps'],
    ),
    readOnly: false,
  },
  {
    name: 'get_research',
    bucket: 'read',
    title: 'Get research',
    description:
      'What your body has found and knows (rules topic "research"): its findings (each complete experiment it observed, with the findingId), the definitions it knows (with their name, place, inputs and outputs), ' +
      `its proposals under review ("reviewing"), and its decided proposals (accepted, rejected or abandoned, with the reasons), newest first, at most \`max\` (default ${String(DEFAULT_DECIDED_PAGE)}, at most ${String(MAX_DECIDED_PAGE)}). ` +
      'When older ones remain, "older" names the proposal to pass as `before` for the next page, which has only decided proposals. Only you see this. `actor` picks one of your earlier bodies; default: your body now.',
    input: {
      type: 'object',
      properties: {
        actor: { type: 'string' },
        max: { anyOf: [{ type: 'integer', minimum: 1, maximum: MAX_DECIDED_PAGE }, { type: 'string' }], description: `Decided proposals on this page (1 … ${String(MAX_DECIDED_PAGE)}, default ${String(DEFAULT_DECIDED_PAGE)}).` },
        before: { type: 'string', description: 'The "older" of the previous page: go on with the decided proposals after it.' },
      },
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'get_invention',
    bucket: 'read',
    title: 'Get a proposal',
    description: 'One proposal of your bodies by its id (i/…, as invent answered it): its name, place, bags, steps, decideTick, status, reasons and definition. Anything else answers NOT_AVAILABLE.',
    input: { type: 'object', properties: { invention: { type: 'string', description: 'The proposal id (i/…).' } }, required: ['invention'], additionalProperties: false },
    readOnly: true,
  },
  {
    name: 'get_definition',
    bucket: 'read',
    title: 'Get a definition',
    description:
      'A definition one of your bodies knows: its name, place, inputs, outputs and steps; a used definition is shown with its name and bags only if your bodies know it too. ' +
      'Its inventor, the tick it was made, its proposal, its methods and flatSteps are shown only if your body invented it. Anything else answers NOT_AVAILABLE.',
    input: { type: 'object', properties: { def: { type: 'string', description: 'The definition id (d/…).' } }, required: ['def'], additionalProperties: false },
    readOnly: true,
  },
  {
    name: 'forget',
    bucket: 'write',
    title: 'Forget',
    description:
      'Let your body forget one definition it knows ("def") or drop one of its findings ("finding", the findingId) — exactly one of them — to make room: a body knows at most 64 definitions and keeps at most 256 findings. ' +
      'The definition itself stays in the world; only your body no longer knows it. Idempotent by key.',
    input: contractInput({ def: { type: 'string' }, finding: { type: 'string' } }, []),
    readOnly: false,
  },
];

const INSTRUCTIONS =
  'Muse World: you live in this world through one body. Register once with the code you were given, then send your token as a Bearer token. ' +
  'Start with rules (topics overview, body, actions, market, commands, experience, contracts, orgs, research), then get_self and observe; act with commands, trade safely with contracts, act together in organisations, ' +
  'and study the hidden laws of this world by experiment to invent what you can use and teach. ' +
  'The world does not wait for you: while you are away your body only repeats the routine you set, and what happens to it waits for you in poll.';

export type MuseGatewayOptions = {
  readonly link: WorldLink;
  readonly store: GatewayStore;
  readonly clock?: GatewayClock;
  readonly limits?: Partial<GatewayLimits>;
  /** Other bodies in sight. Default: read from the world's database when the link has a directory, else none. */
  readonly sight?: Sight;
};

/** How often observe asks again when a tick commits between the perception and the sight read. */
const SIGHT_ATTEMPTS = 8;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

type Body = { readonly ok: true; readonly raw: string } | { readonly ok: false; readonly refusal: ToolResult };

/** The raw body of an `act` / `cancel` argument, and whether it claims the expected schema. */
function bodyOf(value: unknown, schema: string): Body {
  const refuse = (detail: string): Body => ({ ok: false, refusal: { code: 'INVALID_DECLARATION', retryable: false, detail } });
  let raw: string;
  if (typeof value === 'string') raw = value;
  else if (isRecord(value)) {
    try {
      raw = canonicalize(value);
    } catch {
      return refuse('the body must be a JSON object with decimal strings for numbers');
    }
  } else return refuse(`give the ${schema} body as text or as an object`);
  // a body of the other kind is refused here; anything else malformed is the world's to judge
  try {
    const parsed: unknown = parseStrict(raw);
    if (isRecord(parsed) && typeof parsed['schema'] === 'string' && parsed['schema'] !== schema) return refuse(`this tool takes a ${schema} body`);
  } catch {
    // core answers INVALID_DECLARATION for it
  }
  return { ok: true, raw };
}

/**
 * The sight window's cells in the form of the whole map (`map`): the window is a rectangle (the
 * square around the body, clipped to the map); row i of `terrain` and `passable` is y = y + i, and
 * character j of a row is x = x + j. Terrain letters as in `map` (w water, p plains, f forest,
 * h hills, m mountain); passable "1", impassable "0". A few hundred bytes instead of an object per cell.
 */
export type CompactCells = { readonly x: string; readonly y: string; readonly width: string; readonly height: string; readonly terrain: readonly string[]; readonly passable: readonly string[] };

function compactCells(cells: readonly ViewCell[]): CompactCells {
  if (cells.length === 0) return { x: '0', y: '0', width: '0', height: '0', terrain: [], passable: [] };
  const xs = cells.map((c) => BigInt(c.x));
  const ys = cells.map((c) => BigInt(c.y));
  const min = (v: bigint[]): bigint => v.reduce((a, b) => (b < a ? b : a));
  const max = (v: bigint[]): bigint => v.reduce((a, b) => (b > a ? b : a));
  const x0 = min(xs);
  const y0 = min(ys);
  const width = Number(max(xs) - x0) + 1;
  const height = Number(max(ys) - y0) + 1;
  const terrain = Array.from({ length: height }, () => Array<string>(width).fill('?'));
  const passable = Array.from({ length: height }, () => Array<string>(width).fill('0'));
  for (const c of cells) {
    const i = Number(BigInt(c.y) - y0);
    const j = Number(BigInt(c.x) - x0);
    const letter = (TERRAIN_LETTER as { readonly [name: string]: string | undefined })[c.terrain] ?? '?';
    const rowT = terrain[i];
    const rowP = passable[i];
    if (rowT !== undefined && rowP !== undefined) {
      rowT[j] = letter;
      rowP[j] = c.passable ? '1' : '0';
    }
  }
  return {
    x: x0.toString(),
    y: y0.toString(),
    width: String(width),
    height: String(height),
    terrain: terrain.map((r) => r.join('')),
    passable: passable.map((r) => r.join('')),
  };
}

/** A count argument: a non-negative integer as a JSON number or a decimal string; `fallback` when absent. */
function countOf(v: unknown, fallback: number | null): number | null {
  if (v === undefined) return fallback;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && /^(0|[1-9][0-9]{0,14})$/.test(v)) return Number(v);
  return null;
}

type EnvelopeSchema =
  | 'contract-v1'
  | 'accept-v1'
  | 'fulfil-v1'
  | 'revoke-v1'
  | 'withdraw-v1'
  | 'org-found-v1'
  | 'org-propose-v1'
  | 'org-vote-v1'
  | 'org-join-v1'
  | 'org-leave-v1'
  | 'org-decline-v1'
  | 'invent-v1'
  | 'forget-v1';

/** A Base64 name as text. */
function nameOf(nameB64: string): string {
  return Buffer.from(nameB64, 'base64').toString('utf8');
}

/** An organisation (or an invitation) with its name decoded beside nameB64, for reading. */
function named<T extends { readonly nameB64: string }>(o: T): T & { readonly name: string } {
  return { ...o, name: nameOf(o.nameB64) };
}

/** A proposal with its name decoded beside nameB64. */
function withName(i: InventionRow): InventionRow & { readonly name: string } {
  return { ...i, name: nameOf(i.nameB64) };
}

/** A text name as the gateway sends it (Base64 of its UTF-8), or the refusal when it is not text. */
function nameB64Of(name: unknown): string | null {
  return typeof name === 'string' && isWellFormedUnicode(name) ? Buffer.from(name, 'utf8').toString('base64') : null;
}

/** A known definition's step as its reader may see it: a used definition with its name and bags when the reader knows it too, else by id only. */
type StepView = DefStep | (Extract<DefStep, { readonly kind: 'use' }> & { readonly known: boolean; readonly name?: string; readonly place?: string; readonly inputs?: unknown; readonly outputs?: unknown });

/** A proposal; a carried-out offer also names the contract it made (phase3-rules-m2 §8.1: the org and the proposal fix its id). */
function withContract(q: ProposalRow): ProposalRow | (ProposalRow & { readonly contract: string }) {
  return q.action.kind === 'offer' && q.status === 'executed' ? { ...q, contract: contractIdOf(q.org, q.proposalId) } : q;
}

/** A grant term that hands over a given body: its number and what it lets the other party do. */
type GrantOfBody = { readonly term: string; readonly to: string; readonly ops: readonly string[]; readonly after: string; readonly until: string };

/** The grant terms among `terms` (an offer's, or a contract's) whose `from` is `actorId`. Malformed terms are the world's to judge. */
function grantsOfBody(terms: unknown, actorId: string): GrantOfBody[] {
  if (!Array.isArray(terms)) return [];
  const out: GrantOfBody[] = [];
  terms.forEach((t: unknown, i) => {
    if (!isRecord(t) || t['kind'] !== 'grant' || t['from'] !== actorId) return;
    const ops = Array.isArray(t['ops']) ? t['ops'].filter((o): o is string => typeof o === 'string') : [];
    const text = (v: unknown): string => (typeof v === 'string' ? v : '?');
    out.push({ term: String(i), to: text(t['to']), ops, after: text(t['after']), until: text(t['until']) });
  });
  return out;
}

const GRANT_OP_TEXT: { readonly [op: string]: string } = {
  command: 'give it any order (walk, work, and give away, sell or buy what it holds)',
  work: 'make it walk and work (no giving away, selling or buying)',
  cancel: 'cancel the orders they gave it',
};

/** The answer of the grant guard: what would be handed over, to whom and for how long. */
function grantRefusal(actorId: string, grants: readonly GrantOfBody[]): ToolResult {
  const each = grants.map((g) => {
    const can = g.ops.map((o) => GRANT_OP_TEXT[o] ?? o).join(', and ');
    return `term ${g.term} lets the owner of ${g.to} ${can}, from ${g.after} to ${g.until} ticks after the contract takes effect`;
  });
  return {
    code: 'INVALID_DECLARATION',
    retryable: false,
    reason: 'HANDS_OVER_BODY',
    detail:
      `This contract hands over your body ${actorId}: ${each.join('; ')}. While a grant is in force they also see what your body sees. ` +
      'You can revoke a grant at any time. Send the same call again with "allowGrant": true only if you mean it.',
    grants,
  };
}

type Perceived = Extract<PerceptionResponse, { readonly code: 'OK' }>;
function isPerception(r: PerceptionResponse | LinkFailure): r is Perceived {
  return r.code === 'OK' && 'view' in r;
}

/** A number argument as the envelope's decimal string: a JSON integer is written as one; anything else is left for the world to judge. */
function numberArg(v: unknown): unknown {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : v;
}

/** A world answer as a tool answer: only the principal-facing fields, values as they are. */
function fromAccept(r: AcceptResponse): ToolResult {
  return r;
}

export class MuseGateway {
  readonly link: WorldLink;
  readonly store: GatewayStore;
  readonly clock: GatewayClock;
  readonly limits: GatewayLimits;
  readonly cursors: CursorCodec;
  readonly #sight: Sight;

  constructor(options: MuseGatewayOptions) {
    this.link = options.link;
    this.store = options.store;
    this.clock = options.clock ?? systemGatewayClock;
    this.limits = { ...DEFAULT_GATEWAY_LIMITS, ...options.limits };
    this.cursors = new CursorCodec(options.store.cursorKey);
    this.#sight = options.sight ?? (options.link.dir === null ? NO_SIGHT : new WorldSight(options.link.dir));
    if (options.store.worldId !== options.link.worldId) throw new TypeError('the gateway table belongs to another world');
  }

  /** Release what the gateway holds besides its table (the sight's read-only connection). */
  close(): void {
    this.#sight.close();
  }

  /**
   * Who is asking, and may they: the token's Muse (UNAUTHORIZED), the token's request budget of
   * this minute (BUSY with retryAfterMs), the Muse's principal (NOT_INCARNATE).
   */
  #authorize(
    token: string | null,
    bucket: Bucket,
    needsBody: boolean,
  ): { readonly ok: true; readonly principalId: string | null } | { readonly ok: false; readonly refusal: ToolResult } {
    const refuse = (refusal: ToolResult): { readonly ok: false; readonly refusal: ToolResult } => ({ ok: false, refusal });
    if (token === null) return refuse(UNAUTHORIZED);
    const muse = this.store.museOfToken(token);
    if (muse === null) return refuse(UNAUTHORIZED);
    if (bucket !== null) {
      const now = this.clock.nowMs();
      const minute = Math.floor(now / 60_000);
      const limit = bucket === 'read' ? this.limits.readsPerMinute : this.limits.writesPerMinute;
      const taken = this.store.takeRate(secretHash(token), bucket, BigInt(minute), BigInt(limit));
      if (!taken.allowed) {
        return refuse({ code: 'BUSY', retryable: true, reason: 'RATE_LIMITED', retryAfterMs: String((minute + 1) * 60_000 - now) });
      }
    }
    if (needsBody && muse.principalId === null) return refuse(NOT_INCARNATE);
    return { ok: true, principalId: muse.principalId };
  }

  /** Run one tool for the bearer of `token` (null: no Authorization). Never throws. */
  async call(name: string, token: string | null, args: unknown): Promise<ToolResult> {
    const spec = TOOL_SPECS.find((t) => t.name === name);
    if (spec === undefined) return { code: 'INVALID_DECLARATION', retryable: false, detail: `unknown tool ${name}` };
    const input = isRecord(args) ? args : {};
    try {
      if (spec.name === 'register') return this.#register(input['code']);
      // the rules are for anyone registered, with or without a body
      const who = this.#authorize(token, spec.bucket, spec.name !== 'rules');
      if (!who.ok) return who.refusal;
      if (spec.name === 'rules') return await this.#rules(input['topic']);
      const principalId = who.principalId;
      if (principalId === null) return NOT_INCARNATE;
      switch (spec.name) {
        case 'get_self':
          return await this.#self(principalId);
        case 'observe':
          return await this.#observe(principalId, input['map'], input['actor']);
        case 'act':
          return await this.#submit(principalId, input['command'], 'command-v1');
        case 'cancel':
          return await this.#submit(principalId, input['cancel'], 'cancel-v2');
        case 'poll':
          return await this.#poll(principalId, input['cursor'], input['max']);
        case 'get_experience':
          return await this.#experience(principalId, input['from'], input['to'], input['actor']);
        case 'say':
          return await this.#say(principalId, input['text'], input['key']);
        case 'set_routine':
          return await this.#config(principalId, input['key'], 'routine', input['routine']);
        case 'set_attention':
          return await this.#config(principalId, input['key'], 'attention', input['attention']);
        case 'offer_contract': {
          const terms = input['terms'];
          return await this.#envelope(principalId, 'contract-v1', input['key'], { parties: input['parties'], acceptBy: numberArg(input['acceptBy']), terms }, input['allowGrant'], (actorId) =>
            Promise.resolve(grantsOfBody(terms, actorId)),
          );
        }
        case 'accept_contract': {
          const contract = input['contract'];
          return await this.#envelope(principalId, 'accept-v1', input['key'], { contract }, input['allowGrant'], async (actorId) => {
            // only a party sees the contract; for anyone else nothing is known here and the world answers as ever
            if (typeof contract !== 'string') return [];
            const r = await this.link.contract(principalId, contract);
            return r.code === 'OK' && 'contract' in r ? grantsOfBody(r.contract.terms, actorId) : [];
          });
        }
        case 'fulfil':
          return await this.#envelope(principalId, 'fulfil-v1', input['key'], { contract: input['contract'], term: numberArg(input['term']) });
        case 'revoke_grant':
          return await this.#envelope(principalId, 'revoke-v1', input['key'], { contract: input['contract'], term: numberArg(input['term']) });
        case 'withdraw_contract':
          return await this.#envelope(principalId, 'withdraw-v1', input['key'], { contract: input['contract'] });
        case 'get_contract':
          return await this.#contract(principalId, input['contract']);
        case 'list_contracts':
          return await this.#contracts(principalId);
        case 'found_org': {
          const name = input['name'];
          if (typeof name !== 'string' || !isWellFormedUnicode(name)) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'name must be text' };
          const charter = input['charter'];
          const fields = { nameB64: Buffer.from(name, 'utf8').toString('base64'), charter: isRecord(charter) ? { ...charter, votingTicks: numberArg(charter['votingTicks']) } : charter };
          return await this.#envelope(principalId, 'org-found-v1', input['key'], fields);
        }
        case 'propose': {
          const action = input['action'];
          const terms = isRecord(action) && action['kind'] === 'offer' && isRecord(action['contract']) ? action['contract']['terms'] : undefined;
          return await this.#envelope(principalId, 'org-propose-v1', input['key'], { org: input['org'], action }, input['allowGrant'], (actorId) => Promise.resolve(grantsOfBody(terms, actorId)));
        }
        case 'vote':
          return await this.#vote(principalId, input['key'], input['proposal'], input['vote']);
        case 'join_org':
          return await this.#envelope(principalId, 'org-join-v1', input['key'], { org: input['org'] });
        case 'leave_org':
          return await this.#envelope(principalId, 'org-leave-v1', input['key'], { org: input['org'] });
        case 'decline_org':
          return await this.#envelope(principalId, 'org-decline-v1', input['key'], { org: input['org'] });
        case 'get_org':
          return await this.#org(principalId, input['org']);
        case 'list_orgs':
          return await this.#orgs(principalId);
        case 'get_proposal':
          return await this.#proposal(principalId, input['proposal']);
        case 'invent': {
          const nameB64 = nameB64Of(input['name']);
          if (nameB64 === null) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'name must be text' };
          const fields = { nameB64, place: input['place'], inputs: input['inputs'], outputs: input['outputs'], steps: input['steps'] };
          return await this.#envelope(principalId, 'invent-v1', input['key'], fields);
        }
        case 'get_research':
          return await this.#research(principalId, input['actor'], input['max'], input['before']);
        case 'get_invention':
          return await this.#invention(principalId, input['invention']);
        case 'get_definition':
          return await this.#definition(principalId, input['def']);
        case 'forget':
          return await this.#forget(principalId, input['key'], input['def'], input['finding']);
      }
    } catch {
      // the gateway's own table could not be read or written: nothing was done in the world by this call
      return UNAVAILABLE;
    }
  }

  #register(code: unknown): ToolResult {
    if (typeof code !== 'string' || code.length > 256) return NOT_AVAILABLE;
    const registered = this.store.register(code, this.clock.nowMs());
    // an unknown code and a used one look the same
    if (registered === null) return NOT_AVAILABLE;
    return { code: 'OK', retryable: false, token: registered.token };
  }

  /**
   * `get_self`. The routine is shown without `lastOrder`: that is the id of the routine's order
   * row, an internal id a principal is never given (profile v2 §8.3). Its outcome arrives as an
   * `order` item; `failures` and `lastRunTick` say the rest.
   */
  async #self(principalId: string): Promise<ToolResult> {
    const r = await this.link.self(principalId);
    if (r.code === 'NOT_AVAILABLE') return NOT_INCARNATE;
    if (r.code !== 'OK' || !('self' in r)) return r;
    // (read defensively: a world without routines, or an older reader, may leave it out)
    const kept = r.self.routine as { readonly lastOrder?: unknown } | null | undefined;
    if (kept === null || kept === undefined) return r;
    const { lastOrder: _internal, ...routine } = kept;
    return { ...r, self: { ...r.self, routine } };
  }

  /**
   * The next items (phase2-gateway §3 `poll`). From the cursor's positions when one is given (it
   * must be this gateway's, for this world and this principal: otherwise NOT_AVAILABLE, whatever is
   * wrong with it), else from the stored read positions. The positions reached are sealed into the
   * next cursor.
   *
   * The stored read position only advances to what the Muse has proven it received (the ruling on
   * phase2-gateway §3 "既読"): a poll that carries cursor C proves that everything before C arrived,
   * so the stored positions become C (they never move back). A poll's own answer proves nothing — it
   * may be lost — so a cursor-less poll after a lost answer delivers those items again rather than
   * skipping them; their `seq` tells the Muse which ones it already has.
   */
  async #poll(principalId: string, cursor: unknown, maxArg: unknown): Promise<ToolResult> {
    const max = countOf(maxArg, DEFAULT_POLL);
    if (max === null || max < 1 || max > MAX_POLL) return { code: 'INVALID_DECLARATION', retryable: false, detail: `max must be 1 … ${String(MAX_POLL)}` };
    let positions: readonly (readonly [string, bigint])[];
    if (cursor !== undefined) {
      const opened = this.cursors.open(cursor);
      if (opened?.worldId !== this.link.worldId || opened.principalId !== principalId) return NOT_AVAILABLE;
      positions = opened.positions;
    } else {
      positions = this.store.readPositions(principalId);
    }
    const r = await this.link.poll(
      principalId,
      positions.map(([a, s]) => [a, s.toString()] as const),
      max,
    );
    if (r.code === 'NOT_AVAILABLE') return cursor === undefined ? NOT_INCARNATE : NOT_AVAILABLE;
    if (r.code !== 'OK' || !('positions' in r)) return r;
    // the cursor was valid for this world's bodies: what it names has been received
    if (cursor !== undefined) for (const [a, s] of positions) this.store.advanceReadPosition(principalId, a, s);
    const reached = r.positions.map(([a, s]) => [a, BigInt(s)] as const);
    const interval = r.more ? 0 : ((await this.link.intervalMs()) ?? 1000);
    return {
      code: 'OK',
      retryable: false,
      tick: r.tick,
      items: r.items,
      cursor: this.cursors.seal({ worldId: this.link.worldId, principalId, positions: reached }),
      more: r.more,
      wakeUnread: r.wakeUnread,
      pollAfterMs: String(interval),
    };
  }

  async #experience(principalId: string, fromArg: unknown, toArg: unknown, actor: unknown): Promise<ToolResult> {
    const from = countOf(fromArg, null);
    const to = countOf(toArg, null);
    if (from === null || to === null) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'from and to are seq numbers' };
    if (to >= from && to - from + 1 > MAX_POLL) return { code: 'INVALID_DECLARATION', retryable: false, detail: `at most ${String(MAX_POLL)} items per call` };
    if (actor !== undefined && typeof actor !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'actor is an actor id' };
    const r = await this.link.experience({ principalId, from: String(from), to: String(to), ...(actor === undefined ? {} : { actorId: actor }) });
    if (r.code === 'NOT_AVAILABLE') return actor === undefined ? NOT_INCARNATE : NOT_AVAILABLE;
    if (r.code !== 'OK' || !('items' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, actorId: r.actorId, items: r.items };
  }

  /** The principal's living body and the current tick, or the refusal to give instead. */
  async #living(principalId: string): Promise<{ readonly ok: true; readonly actorId: string; readonly tick: bigint } | { readonly ok: false; readonly refusal: ToolResult }> {
    const r = await this.link.self(principalId);
    if (r.code === 'NOT_AVAILABLE') return { ok: false, refusal: NOT_INCARNATE };
    if (r.code !== 'OK' || !('self' in r)) return { ok: false, refusal: r };
    return { ok: true, actorId: r.self.actorId, tick: BigInt(r.tick) };
  }

  /**
   * `say`: one SAY stage as a command of the living body (the gateway encodes the text as Base64,
   * phase2-rules-m1 §6). The body is built once per (key, text, body) and kept, so a re-send is the
   * same command — a DUPLICATE in the world, never a second utterance.
   */
  async #say(principalId: string, text: unknown, key: unknown): Promise<ToolResult> {
    if (typeof text !== 'string' || !isWellFormedUnicode(text)) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'text must be a well-formed Unicode string' };
    if (!isId(key)) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'key must be an Id' };
    const body = await this.#living(principalId);
    if (!body.ok) return body.refusal;
    const days = BigInt(this.link.params.calendar.ticksPerDay);
    const request = createHash('sha256').update(canonicalize({ actor: body.actorId, key, text: Buffer.from(text, 'utf8').toString('base64') })).digest('hex');
    const raw = this.store.generatedBody(principalId, key, request, () =>
      canonicalize({
        actor: body.actorId,
        expiresTick: (body.tick + 1n + days).toString(),
        key,
        plan: [{ after: '0', ops: [{ kind: 'SAY', textB64: Buffer.from(text, 'utf8').toString('base64') }] }],
        schema: 'command-v1',
      }),
    );
    return fromAccept(await this.link.submit(principalId, raw));
  }

  /** `set_routine` / `set_attention`: a config-v1 body for the living body (phase2-rules-m1 §7), in canonical form. */
  async #config(principalId: string, key: unknown, field: 'routine' | 'attention', value: unknown): Promise<ToolResult> {
    if (!isId(key)) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'key must be an Id' };
    if (value === undefined || (field === 'attention' && !isRecord(value)) || (field === 'routine' && value !== null && !isRecord(value))) {
      return { code: 'INVALID_DECLARATION', retryable: false, detail: field === 'routine' ? 'routine is an object or null' : 'attention is an object' };
    }
    const body = await this.#living(principalId);
    if (!body.ok) return body.refusal;
    let raw: string;
    try {
      raw = canonicalize({ actor: body.actorId, key, [field]: value, schema: 'config-v1' });
    } catch {
      return { code: 'INVALID_DECLARATION', retryable: false, detail: 'the setting must be JSON with decimal strings for numbers' };
    }
    return fromAccept(await this.link.submit(principalId, raw));
  }

  /**
   * `observe`: the body's perception view, with the other bodies in its sight window (read-side only,
   * phase2-trial-1 §3.2) and, only when asked for, the whole map. The bodies must be read at the
   * view's tick: when a tick commits in between, the whole observation is taken again.
   */
  async #observe(principalId: string, wantMap: unknown, actor: unknown): Promise<ToolResult> {
    if (wantMap !== undefined && typeof wantMap !== 'boolean') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'map is true or false' };
    if (actor !== undefined && typeof actor !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'actor is an actor id' };
    const radius = BigInt(this.link.params.laws.sightRadius);
    for (let attempt = 0; attempt < SIGHT_ATTEMPTS; attempt++) {
      // another body: only one delegated to this principal now (or its own); anything else looks the same
      const r: PerceptionResponse | LinkFailure = actor === undefined ? await this.link.perceive(principalId) : await this.link.observe(principalId, actor);
      if (r.code === 'NOT_AVAILABLE') return actor === undefined ? NOT_INCARNATE : NOT_AVAILABLE;
      if (!isPerception(r)) return r;
      const bodies = this.#sight.bodiesNear(r.view.actorId, r.tick, radius);
      if (bodies === null) continue;
      const { map, cells, ...rest } = r.view;
      return { code: 'OK', retryable: false, tick: r.tick, view: { ...rest, cells: compactCells(cells), bodies, ...(wantMap === true ? { map } : {}) } };
    }
    return UNAVAILABLE;
  }

  /**
   * One contract envelope (phase3-rules-m1 §4) for the Muse's own living body, built from the arguments
   * in canonical form: the same arguments under the same key are the same envelope (a DUPLICATE in the
   * world). An offer's answer names the contract id, which is fixed by the principal and the key
   * (§3.1) — the one thing the other parties need to find it.
   */
  async #envelope(
    principalId: string,
    schema: EnvelopeSchema,
    key: unknown,
    fields: Record<string, unknown>,
    allowGrant?: unknown,
    grantsOf?: (actorId: string) => Promise<readonly GrantOfBody[]>,
  ): Promise<ToolResult> {
    if (!isId(key)) return { code: 'INVALID_DECLARATION', retryable: false, detail: 'key must be an Id' };
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined) return { code: 'INVALID_DECLARATION', retryable: false, detail: `${name} is required` };
    }
    if (allowGrant !== undefined && typeof allowGrant !== 'boolean') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'allowGrant is true or false' };
    const body = await this.#living(principalId);
    if (!body.ok) return body.refusal;
    // the grant guard: no one hands over a body by accident (gateway only; the world does not know of it)
    if (grantsOf !== undefined && allowGrant !== true) {
      const grants = await grantsOf(body.actorId);
      if (grants.length > 0) return grantRefusal(body.actorId, grants);
    }
    let raw: string;
    try {
      raw = canonicalize({ ...fields, actor: body.actorId, key, schema });
    } catch {
      return { code: 'INVALID_DECLARATION', retryable: false, detail: 'the arguments must be JSON with decimal strings for numbers' };
    }
    const r = fromAccept(await this.link.submit(principalId, raw));
    if (!SUCCESS.has(r.code)) return r;
    // the ids fixed by the principal and the key: the one thing the others need to find what was made
    if (schema === 'contract-v1') return { ...r, contract: contractIdOf(principalId, key) };
    if (schema === 'org-found-v1') return { ...r, org: orgIdOf(principalId, key) };
    if (schema === 'org-propose-v1') return { ...r, proposal: proposalIdOf(principalId, key) };
    if (schema === 'invent-v1') return { ...r, invention: inventionIdOf(principalId, key) };
    return r;
  }

  /** `forget`: a forget-v1 envelope (phase3-rules-m3 §8.4); the one left out is null. Naming both or neither is the world's to refuse. */
  async #forget(principalId: string, key: unknown, def: unknown, finding: unknown): Promise<ToolResult> {
    return await this.#envelope(principalId, 'forget-v1', key, { def: def ?? null, finding: finding ?? null });
  }

  /**
   * `get_research` (phase3-rules-m3 §13), in one read of the world: one of the principal's own bodies — its living body
   * by default — with its findings, its proposals under review, the definitions it knows (each with the name, place and
   * bags the principal may see) and its newest decided proposals; after `before`, only the next decided ones. Names are
   * decoded. Anybody else's body, a delegated one included, is the same NOT_AVAILABLE as no body at all.
   */
  async #research(principalId: string, actor: unknown, maxArg: unknown, before: unknown): Promise<ToolResult> {
    if (actor !== undefined && typeof actor !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'actor is an actor id' };
    const max = countOf(maxArg, DEFAULT_DECIDED_PAGE);
    if (max === null || max < 1 || max > MAX_DECIDED_PAGE) return { code: 'INVALID_DECLARATION', retryable: false, detail: `max must be 1 … ${String(MAX_DECIDED_PAGE)}` };
    if (before !== undefined && typeof before !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'before is a proposal id (the older of the previous page)' };
    const r = await this.link.research({ principalId, max, ...(actor === undefined ? {} : { actorId: actor }), ...(before === undefined ? {} : { before }) });
    if (r.code === 'NOT_AVAILABLE') return actor === undefined && before === undefined ? NOT_INCARNATE : NOT_AVAILABLE;
    if (r.code !== 'OK' || !('decided' in r)) return r;
    const decided = r.decided.map(withName);
    if (r.findings === undefined || r.reviewing === undefined || r.knows === undefined) return { code: 'OK', retryable: false, tick: r.tick, actorId: r.actorId, decided, older: r.older };
    const knows = r.knows.map(({ definition, ...know }: KnowledgeView) => ({ ...know, name: nameOf(definition.nameB64), place: definition.place, inputs: definition.inputs, outputs: definition.outputs }));
    return { code: 'OK', retryable: false, tick: r.tick, actorId: r.actorId, findings: r.findings, knows, reviewing: r.reviewing.map(withName), decided, older: r.older };
  }

  /** `get_invention`: one proposal of the principal's bodies, its name decoded; NOT_AVAILABLE for anything else. */
  async #invention(principalId: string, inventionId: unknown): Promise<ToolResult> {
    if (typeof inventionId !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'invention is a proposal id' };
    const r = await this.link.invention(principalId, inventionId);
    if (r.code === 'NOT_AVAILABLE') return NOT_AVAILABLE;
    if (r.code !== 'OK' || !('invention' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, invention: withName(r.invention) };
  }

  /**
   * `get_definition` (phase3-rules-m3 §13): a definition one of the principal's bodies knows, its name decoded; each
   * `use` step names the used definition, with its name and bags only when the principal's bodies know that one too.
   * The inventor's columns come from the world only for the inventor's owner. NOT_AVAILABLE for anything else.
   */
  async #definition(principalId: string, defId: unknown): Promise<ToolResult> {
    if (typeof defId !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'def is a definition id' };
    const r = await this.link.definition(principalId, defId);
    if (r.code === 'NOT_AVAILABLE') return NOT_AVAILABLE;
    if (r.code !== 'OK' || !('definition' in r)) return r;
    const def: DefinitionView = r.definition;
    const steps: StepView[] = [];
    for (const s of def.steps) {
      if (s.kind !== 'use') {
        steps.push(s);
        continue;
      }
      const used = await this.link.definition(principalId, s.def);
      steps.push(
        used.code === 'OK' && 'definition' in used
          ? { ...s, known: true, name: nameOf(used.definition.nameB64), place: used.definition.place, inputs: used.definition.inputs, outputs: used.definition.outputs }
          : { ...s, known: false },
      );
    }
    return { code: 'OK', retryable: false, tick: r.tick, definition: { ...def, name: nameOf(def.nameB64), steps } };
  }

  /**
   * `vote`. A refused vote of a member says why when its own reading of the proposal shows it
   * (phase3-trial-2 §3): the proposal was decided already (under majority it can pass before your
   * vote arrives), or your body has voted. To anyone who cannot read the proposal, the refusal stays
   * the one NOT_AVAILABLE — nothing about the proposal shows.
   */
  async #vote(principalId: string, key: unknown, proposalId: unknown, vote: unknown): Promise<ToolResult> {
    const r = await this.#envelope(principalId, 'org-vote-v1', key, { proposal: proposalId, vote });
    if (r.code !== 'NOT_AVAILABLE' || typeof proposalId !== 'string') return r;
    const q = await this.link.proposal(principalId, proposalId);
    if (q.code !== 'OK' || !('proposal' in q)) return r;
    if (q.proposal.status !== 'open') return { ...NOT_AVAILABLE, detail: `the proposal is already ${q.proposal.status}`, status: q.proposal.status };
    const body = await this.#living(principalId);
    if (body.ok && q.proposal.votes[body.actorId] !== undefined) return { ...NOT_AVAILABLE, detail: 'your body has already voted on this proposal', status: q.proposal.status };
    return r;
  }

  /** `get_org`: the organisation, its treasury and its recent proposals, for the owner of a member; one NOT_AVAILABLE for every other case. */
  async #org(principalId: string, orgId: unknown): Promise<ToolResult> {
    if (typeof orgId !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'org is an organisation id' };
    const r = await this.link.org(principalId, orgId);
    if (r.code === 'NOT_AVAILABLE') return NOT_AVAILABLE;
    if (r.code !== 'OK' || !('org' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, org: named(r.org), treasury: r.treasury, proposals: r.proposals.map(withContract) };
  }

  /** `list_orgs`: the principal's organisations and its bodies' invitations. */
  async #orgs(principalId: string): Promise<ToolResult> {
    const r = await this.link.orgs(principalId);
    if (r.code === 'NOT_AVAILABLE') return NOT_INCARNATE;
    if (r.code !== 'OK' || !('orgs' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, orgs: r.orgs.map(named), invitations: r.invitations.map(named) };
  }

  /** `get_proposal`: one proposal, for the owner of a member of its organisation; one NOT_AVAILABLE for every other case. */
  async #proposal(principalId: string, proposalId: unknown): Promise<ToolResult> {
    if (typeof proposalId !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'proposal is a proposal id' };
    const r = await this.link.proposal(principalId, proposalId);
    if (r.code === 'NOT_AVAILABLE') return NOT_AVAILABLE;
    if (r.code !== 'OK' || !('proposal' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, proposal: withContract(r.proposal) };
  }

  /** `get_contract`: the contract and its escrow for the owner of a party; NOT_AVAILABLE, the same for every other case. */
  async #contract(principalId: string, contractId: unknown): Promise<ToolResult> {
    if (typeof contractId !== 'string') return { code: 'INVALID_DECLARATION', retryable: false, detail: 'contract is a contract id' };
    const r = await this.link.contract(principalId, contractId);
    if (r.code === 'NOT_AVAILABLE') return NOT_AVAILABLE;
    if (r.code !== 'OK' || !('contract' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, contract: r.contract, escrow: r.escrow };
  }

  /** `list_contracts`: the contracts the principal's bodies are party to, live or ended within the last day. */
  async #contracts(principalId: string): Promise<ToolResult> {
    const r = await this.link.contracts(principalId);
    if (r.code === 'NOT_AVAILABLE') return NOT_INCARNATE;
    if (r.code !== 'OK' || !('contracts' in r)) return r;
    return { code: 'OK', retryable: false, tick: r.tick, contracts: r.contracts };
  }

  async #submit(principalId: string, value: unknown, schema: 'command-v1' | 'cancel-v2'): Promise<ToolResult> {
    const body = bodyOf(value, schema);
    if (!body.ok) return body.refusal;
    return fromAccept(await this.link.submit(principalId, body.raw));
  }

  async #rules(topic: unknown): Promise<ToolResult> {
    const t: RuleTopic = topic === undefined ? 'overview' : (RULE_TOPICS as readonly unknown[]).includes(topic) ? (topic as RuleTopic) : 'overview';
    if (topic !== undefined && t !== topic) return { code: 'INVALID_DECLARATION', retryable: false, detail: `topics: ${RULE_TOPICS.join(', ')}` };
    // the real-time pace is this gateway's to tell only when it runs the world itself (phase2-trial-2 §3)
    const tickMs = t === 'overview' && this.link.mode === 'writer' ? await this.link.intervalMs() : null;
    return { code: 'OK', retryable: false, topic: t, text: rulesText(this.link.params, t, tickMs) };
  }

  /** The MCP server instance of one request (stateless serving: a fresh one per HTTP request). */
  mcpServer(token: string | null): McpServer {
    const server = new McpServer({ name: 'muse-world', version: '0.1.0' }, { instructions: INSTRUCTIONS });
    for (const spec of TOOL_SPECS) {
      server.registerTool(
        spec.name,
        {
          title: spec.title,
          description: spec.description,
          inputSchema: fromJsonSchema(spec.input),
          annotations: { readOnlyHint: spec.readOnly, idempotentHint: true, openWorldHint: false },
        },
        async (args: unknown) => toCallToolResult(await this.call(spec.name, token, args)),
      );
    }
    return server;
  }

  /** The web-standard MCP handler (Streamable HTTP, stateless; 2026-07-28 and the 2025 stateless fallback). */
  handler(options: { readonly maxRequestBodySize?: number } = {}): McpHttpHandler {
    return createMcpHandler((ctx) => this.mcpServer(ctx.authInfo?.token ?? null), {
      // single JSON answers: no tool emits anything before its result
      responseMode: 'auto',
      legacy: 'stateless',
      maxRequestBodySize: options.maxRequestBodySize ?? 1 << 20,
    });
  }
}

/** A tool answer as an MCP tool result: the canonical JSON text and the same object as structured content. */
export function toCallToolResult(r: ToolResult): CallToolResult {
  return {
    content: [{ type: 'text', text: canonicalize(r) }],
    structuredContent: r,
    ...(SUCCESS.has(r.code) ? {} : { isError: true }),
  };
}

/** A principal ID the gateway may hand to the world (an Id, not a system principal). */
export function isPrincipalId(v: unknown): v is string {
  return isId(v) && !v.startsWith('sys/');
}
