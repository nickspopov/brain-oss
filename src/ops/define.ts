// Registry operation definition.
import type { z } from 'zod';
import type { AccessContext } from '../core/guard.js';
import type { AuthenticatedPrincipal } from '../core/tokens.js';

export type Effect = 'read' | 'write' | 'admin';
/**
 * `admin` — the admin capability: a superadmin or a principal explicitly granted the capability.
 * `curator` — the curator role: a human superadmin or a member of the group `curators` (flag computed at authentication).
 */
export type Requires = 'any' | 'human' | 'admin' | 'superadmin' | 'curator';
export type Adapter = 'mcp' | 'mcpl' | 'rest';
export type FeatureSet = 'brain.read' | 'brain.write' | 'brain.review' | 'brain.admin';
export type Via = 'mcp' | 'mcpl' | 'rest' | 'ui' | 'cli' | 'import' | 'system';

/** Who is calling: built by the adapter after transport authentication. */
export interface Caller {
  principal: AuthenticatedPrincipal;
  tokenId?: string | undefined;
  sessionId?: string | undefined;
  via: Via;
  /** Finer than `via` for the audit: MCP over HTTP or through the stdio proxy (`mcp-http` | `mcp-stdio`). */
  route?: string | undefined;
  ip: string | null;
  requestId?: string | undefined;
  /** Aborts when the client goes away (a parked wait for mail is released at once). */
  signal?: AbortSignal | undefined;
  /**
   * REST with `X-Brain-Render: text` (contract 1.25): the answer is the text MCP `tools/call` returns, so everything that
   * depends on the adapter's presentation (notes, attachments, hints) follows MCP; visibility stays the REST one.
   */
  render?: 'text' | undefined;
}

/** JSON Schema keyword of an input field that carries a password or another secret (contract 1.25). */
export const SENSITIVE_KEYWORD = 'x-brain-sensitive';

/**
 * Marks an input field as sensitive: OpenAPI and MCP schemas carry `x-brain-sensitive: true`, and the client CLI refuses
 * to send it from flags or files (it would sit on argv or in shell history). The registry test requires the mark on every
 * input field named like a password, secret or token.
 */
export function sensitive<T extends z.ZodType>(schema: T): T {
  return schema.meta({ [SENSITIVE_KEYWORD]: true }) as T;
}

/** Handler context: the guard access context plus the caller. */
export interface OpContext extends AccessContext {
  caller: Caller;
}

/**
  * What the isolation test knows about a hidden space. The operation factory builds from it
  * addressed inputs (targeting hidden things) and broad inputs ("everything I can access").
 */
export interface IsolationTarget {
  space: string;
  paths: string[];
  docIds: string[];
  proposalIds: string[];
  queries: string[];
}

export interface IsolationInputs {
  /** Inputs targeting hidden objects; the answer must match the answer for `missing`. */
  addressed: { input: unknown; missing: unknown }[];
  /** Inputs without an address: the answer must contain neither canaries nor the hidden id. */
  broad: unknown[];
}

export type IsolationSpec =
  | { kind: 'inputs'; build: (hidden: IsolationTarget) => IsolationInputs }
  | { kind: 'not_applicable'; reason: string };

/** Rewrites one accepted spelling of the input to the canonical fields (ops/aliases.ts); pure, sees only the input. */
export type InputAlias = (input: Readonly<Record<string, unknown>>) => Record<string, unknown>;

export interface OpDef<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  name: string;
  summary: string;
  description: string;
  input: I;
  /**
   * Other spellings of the input, applied in order to the raw input before validation: for validation, request_id and
   * the audit an alias call is the canonical call. Not in the JSON Schema; the description names them.
   */
  aliases?: readonly InputAlias[];
  output: O;
  effect: Effect;
  requires: Requires;
  expose: readonly Adapter[];
  featureSet: FeatureSet;
  idempotent: boolean;
  handler: (ctx: OpContext, input: z.output<I>) => z.input<O> | Promise<z.input<O>>;
  render?: (output: z.output<O>) => string;
  isolation: IsolationSpec;
  /**
    * The response contains a secret (plaintext token) and is not saved for idempotency: a replay with the same
    * request_id gets `conflict` with this `reason`.
   */
  withholdReplay?: string;
  /**
    * Before returning a saved response (a `request_id` replay), re-check current access;
    * throws `not_found` if the object in the response is no longer visible.
   */
  replayCheck?: (ctx: OpContext, output: unknown) => void;
  /**
   * A people-only UI v2 operation (contract 1.21–1.23: `jump`, `catalog`, and `today`, `recents`, `space_pin`,
   * `conversations`, `conversation_get`, `digest` when they land). Every such op sets it — one line in its
   * definition — and gets, centrally:
   * - no legacy handoff hint on its answer (no REST/UI `handoff` field, no MCP inbox lines; `ops/handoff.ts`): that
   *   hint counts the legacy mailbox population, Guest inboxes included, so it would make the envelope of a new view
   *   depend on mail the view must treat as absent (spec §9.0.2g, §9.4.1 T1);
   * - absence from the tool set of a Guest-only caller (`guestOnly` in `ops/orient.ts`): a person whose only
   *   memberships are Guest — active or archived — gets the unknown-op `not_found`, also after the last Guest
   *   space is archived (§9.4.1 T4).
   * Requires `requires: 'human'` and `expose: ['rest']` (checked by defineOp). Existing operations do not set it and
   * keep their 1.20 behaviour.
   */
  peopleOnlyUi?: true;
  /**
   * `false`: the one explicit opt-out from request_id replay for a write. Every other write is idempotent (accepts
   * `request_id`, stores and replays its response). An opted-out write is a set operation whose repeat has the same
   * end state (`space_pin`, spec §9.3.2): `idempotent: false`, no `request_id` in its input, nothing stored, and
   * OpenAPI shows `x-brain-idempotent: false`. Checked by defineOp; the registry test names the only op that sets it.
   */
  replay?: false;
  /**
   * Secret channels (`secret_*`, contract 1.25): nothing about the call is kept by the generic pipeline — no
   * request_id (the input rejects one), no idempotency row (not even the input hash), no success audit row and no
   * response attachments (orientation, handoff hints) in `execute`; the core writes its own metadata-only audit row per
   * state transition. Admitted to every caller's tool set (ops/orient.ts), the pair rule decides each call. Checked by
   * defineOp: only the SECRET_OPS names, REST only, `idempotent: false`, a strict object input without request_id.
   */
  ephemeral?: true;
  /** Request limit class when it is not the one of the effect: `search` for operations that run the search engine. */
  rateClass?: 'search';
  /** `detail` field of the audit row of a successful call (e.g. the search query string). */
  auditDetail?: (input: z.output<I>, output: z.output<O>) => Record<string, unknown> | undefined;
  /** Document and revision of a successful read for the audit row (who read the document). */
  auditTarget?: (output: z.output<O>) => { doc_id: string; rev?: number };
  /**
   * The operation was removed from the contract but stays registered with its schemas: it is not
   * advertised (MCP tools/list, OpenAPI) and every call answers `gone` before input validation.
   */
  removed?: true;
}

const NAME_RE = /^[a-z][a-z0-9_]*$/;
/** The only operations that may be `ephemeral` (secret channels). */
export const SECRET_OPS: ReadonlySet<string> = new Set(['secret_open', 'secret_get', 'secret_list', 'secret_send', 'secret_wait', 'secret_ack', 'secret_cancel']);
/** The only write allowed to opt out of request_id replay (`replay: false`, spec §9.3.2). */
const REPLAY_OPT_OUT: ReadonlySet<string> = new Set(['space_pin']);

export function defineOp<I extends z.ZodType, O extends z.ZodType>(def: OpDef<I, O>): OpDef<I, O> {
  if (!NAME_RE.test(def.name)) throw new Error(`operation name must be snake_case: ${def.name}`);
  if (def.name.startsWith('admin_') && def.requires !== 'admin' && def.requires !== 'superadmin') {
    throw new Error(`admin operations require the admin capability: ${def.name}`);
  }
  if (def.peopleOnlyUi && (def.requires !== 'human' || def.expose.length !== 1 || def.expose[0] !== 'rest')) {
    throw new Error(`people-only UI operations require a person and REST only: ${def.name}`);
  }
  if (def.ephemeral) {
    if (!SECRET_OPS.has(def.name)) throw new Error(`only secret_* operations may be ephemeral: ${def.name}`);
    if (def.expose.length !== 1 || def.expose[0] !== 'rest' || def.idempotent || def.replay !== undefined || def.withholdReplay !== undefined || def.peopleOnlyUi) {
      throw new Error(`an ephemeral operation is REST only, not idempotent and has no replay options: ${def.name}`);
    }
    if (!strictWithout(def.input, 'request_id')) throw new Error(`an ephemeral operation needs a strict object input without request_id: ${def.name}`);
    return def;
  }
  if (def.replay === false) {
    if (def.effect !== 'write' || def.idempotent) {
      throw new Error(`replay: false is the opt-out of a write that is not idempotent: ${def.name}`);
    }
    // One approved exception, enforced here so it holds for every consumer of defineOp (the registry and the byte
    // routes alike), not only for the operations a test enumerates.
    if (!REPLAY_OPT_OUT.has(def.name)) {
      throw new Error(`only ${[...REPLAY_OPT_OUT].join(', ')} may opt out of request_id replay: ${def.name}`);
    }
    // The input must actually reject undeclared keys (a strict object): a default object would silently strip a
    // request_id and a passthrough/catchall object would keep it, so a client could send a replay key to a write that
    // is never replayed.
    if (!isStrictObject(def.input)) {
      throw new Error(`a write without replay needs a strict object input that rejects undeclared keys: ${def.name}`);
    }
    if (!strictWithout(def.input, 'request_id')) {
      throw new Error(`a write without replay takes no request_id: ${def.name}`);
    }
  } else if (def.effect === 'write' && !def.idempotent) {
    throw new Error(`write operations accept request_id: ${def.name}`);
  }
  return def;
}

type ZodObjectDef = { type?: string; shape?: Record<string, unknown>; catchall?: { _zod?: { def?: { type?: string } } } };
const zodDef = (schema: unknown): ZodObjectDef | undefined => (schema as { _zod?: { def?: ZodObjectDef } })._zod?.def;

/** A strict object: a default object would silently strip undeclared keys, a passthrough/catchall one keep them. */
function isStrictObject(schema: unknown): boolean {
  const zdef = zodDef(schema);
  return zdef?.type === 'object' && zdef.catchall?._zod?.def?.type === 'never';
}

/** A strict object input that does not declare `key`. */
function strictWithout(schema: unknown, key: string): boolean {
  const shape = zodDef(schema)?.shape;
  return isStrictObject(schema) && shape !== undefined && !(key in shape);
}

/** A registry operation not bound to specific schema types. */
export type AnyOp = OpDef<z.ZodType, z.ZodType>;
