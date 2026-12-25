// Audit: one row per call. Document contents and tokens never get here.
import { insertAudit, queryAudit } from '../store/audit.js';
import { getPrincipalByName } from '../store/principals.js';
import { getSpaceBySlug } from '../store/spaces.js';
import type { AuditInsert } from '../store/types.js';
import { CONTRACT_VERSION } from '../version.js';
import type { Core } from './context.js';
import { openCursor, sealCursor, type CursorOwner } from './cursor.js';
import { ERROR_CODES } from './errors.js';
import { readableDocViews, type AccessContext } from './guard.js';

/** Limit of detail: admin rows carry input and result. */
const MAX_DETAIL = 8192;

export interface AuditEntry extends Omit<AuditInsert, 'ts' | 'detail'> {
  detail?: Record<string, unknown> | null;
  /** Route of the call (`mcp-http`, `mcp-stdio`, …); derived from `via` when absent. */
  route?: string | undefined;
}

/** Route of a call when the adapter did not name one: MCP is HTTP unless the stdio proxy said so. */
export function routeOf(via: string): string {
  return via === 'mcp' ? 'mcp-http' : via;
}

/**
 * Every row records in `detail` the route and the contract version,
 * after the operation's own keys (which never change).
 */
export function recordAudit(core: Core, entry: AuditEntry): void {
  const { route, detail: own, ...row } = entry;
  const meta: Record<string, unknown> = { route: route ?? routeOf(row.via), contract: CONTRACT_VERSION };
  let detail = JSON.stringify({ ...(own ?? {}), ...meta });
  if (detail.length > MAX_DETAIL) {
    // Sacrifice the result first: the input says what exactly was requested.
    const input = own && 'input' in own ? JSON.stringify({ input: own.input, truncated: true, ...meta }) : undefined;
    detail = input !== undefined && input.length <= MAX_DETAIL ? input : JSON.stringify({ truncated: true, ...meta });
  }
  insertAudit(core.db, { ...row, ts: core.now(), detail });
}

/** Rows of one kind of denial per key (IP or principal) per minute. */
export const DENIAL_ROWS_PER_MINUTE = 20;
const MINUTE = 60_000;
const MAX_DENIAL_KEYS = 10_000;

interface DenialWindow {
  start: number;
  written: number;
  suppressed: number;
  /** Skipped in the previous window: goes into detail.suppressed of the first row of the new window. */
  carried: number;
}

const denialWindows = new WeakMap<Core, Map<string, DenialWindow>>();

/**
 * Audit row for a denial that can come as a flood: failed authentication,
 * `rate_limited`, `not_found` for an unknown operation. At most DENIAL_ROWS_PER_MINUTE rows
 * per minute are written per key; skipped ones are counted and go into `detail.suppressed`
 * of the first row of the next minute. Returns whether the row was written.
 */
export function recordDenial(core: Core, key: string, entry: AuditEntry): boolean {
  let windows = denialWindows.get(core);
  if (!windows) {
    windows = new Map();
    denialWindows.set(core, windows);
  }
  const now = core.now();
  let w = windows.get(key);
  if (!w || now - w.start >= MINUTE) {
    if (!w && windows.size >= MAX_DENIAL_KEYS) {
      for (const [k, old] of windows) if (now - old.start >= MINUTE && old.suppressed === 0) windows.delete(k);
      if (windows.size >= MAX_DENIAL_KEYS) windows.clear();
    }
    w = { start: now, written: 0, suppressed: 0, carried: w?.suppressed ?? 0 };
    windows.set(key, w);
  }
  if (w.written >= DENIAL_ROWS_PER_MINUTE) {
    w.suppressed++;
    return false;
  }
  w.written++;
  const carried = w.carried;
  w.carried = 0;
  recordAudit(core, carried > 0 ? { ...entry, detail: { ...(entry.detail ?? {}), suppressed: carried } } : entry);
  return true;
}

export interface AuditQueryInput {
  principal?: string | undefined;
  op?: string | undefined;
  outcome?: string | undefined;
  space?: string | undefined;
  docId?: string | undefined;
  since?: number | undefined;
  until?: number | undefined;
  cursor?: string | undefined;
  limit: number;
}

export interface AuditEntryOut {
  id: number;
  ts: number;
  principal: string | null;
  token_id: string | null;
  via: string;
  op: string;
  outcome: string;
  space: string | null;
  doc_id: string | null;
  rev: number | null;
  request_id: string | null;
  ip: string | null;
  detail: Record<string, unknown> | null;
}

/**
 * `admin_audit_query`: the log, newest first, with filters and a cursor.
 * Access (capability `admin`) is checked by execute via `requires`. Unknown principals or
 * spaces in the filter give an empty result.
 */
export function auditQuery(ctx: CursorOwner & { core: Core }, input: AuditQueryInput): { entries: AuditEntryOut[]; next_cursor?: string } {
  const core = ctx.core;
  const params = { ...input, cursor: undefined, limit: undefined };
  const beforeId = input.cursor === undefined ? undefined : openCursor(ctx, 'audit', input.cursor, params);
  let principalId: string | undefined;
  if (input.principal !== undefined) {
    const p = getPrincipalByName(core.db, core.tenantId, input.principal);
    if (!p) return { entries: [] };
    principalId = p.id;
  }
  let spaceId: string | undefined;
  if (input.space !== undefined) {
    const s = getSpaceBySlug(core.db, core.tenantId, input.space);
    if (!s) return { entries: [] };
    spaceId = s.id;
  }
  const rows = queryAudit(core.db, {
    principalId,
    op: input.op,
    outcome: input.outcome,
    spaceId,
    docId: input.docId,
    since: input.since,
    until: input.until,
    beforeId,
    limit: input.limit + 1,
  });
  const page = rows.slice(0, input.limit);
  const entries = page.map((r) => ({
    id: r.id,
    ts: r.ts,
    principal: r.principal_name,
    token_id: r.token_id,
    via: r.via,
    op: r.op,
    outcome: r.outcome,
    space: r.space_slug,
    doc_id: r.doc_id,
    rev: r.rev,
    request_id: r.request_id,
    ip: r.ip,
    detail: r.detail === null ? null : (JSON.parse(r.detail) as Record<string, unknown>),
  }));
  const last = page[page.length - 1];
  return rows.length > input.limit && last ? { entries, next_cursor: sealCursor(ctx, 'audit', last.id, params) } : { entries };
}

// --- grouped audit (contract 1.23, UI v2 "What did … do?") ------------------------------------------------

/**
 * Families of operations: the pickers of the Audit screen (`catalog`) and the family of an audit group. A code
 * constant; the keys are the fixed op set of grouped audit — every registry operation, the byte routes and the
 * calls the server audits outside the registry (sign-in, the MCP transport, CLI import, maintenance).
 */
export const OP_FAMILIES = ['read', 'write', 'review', 'mail', 'profile', 'orientation', 'admin', 'sign_in', 'other'] as const;
export type OpFamily = (typeof OP_FAMILIES)[number];

const FAMILY_OPS: Readonly<Record<Exclude<OpFamily, 'admin' | 'other'>, readonly string[]>> = {
  read: [
    'read', 'list', 'search', 'history', 'diff', 'export', 'activity', 'changes', 'spaces', 'jump', 'catalog', 'recents',
    'digest', 'today', 'conversations', 'conversation_get', 'doc_raw', 'doc_media', 'file_get', 'export_download',
  ],
  write: ['write', 'edit', 'move', 'delete', 'restore', 'revert', 'file_upload', 'import'],
  review: ['propose', 'proposal_list', 'proposal_get', 'proposal_decide', 'proposal_withdraw', 'space_rules_approve', 'curation_unsorted_list'],
  mail: [
    'handoff_send', 'handoff_inbox', 'handoff_recipients', 'handoff_ack', 'handoff_wait', 'inbox_poll',
    // Secret channels (1.25) run between mail-reachable principals; secret_close is the core's own row for a close by
    // expiry or revoked reachability.
    'secret_open', 'secret_get', 'secret_list', 'secret_send', 'secret_wait', 'secret_ack', 'secret_cancel', 'secret_close',
  ],
  profile: ['profile_get', 'profile_update', 'space_pin'],
  orientation: ['start_here', 'whoami'],
  sign_in: ['auth_login', 'auth_fail', 'account_password_change', 'mcp_request'],
};

/** Admin operations of the registry, plus maintenance audited as admin work. */
const ADMIN_OPS: readonly string[] = [
  'admin_space_create', 'admin_space_update', 'admin_space_archive', 'admin_space_unarchive', 'admin_space_list',
  'admin_principal_create', 'admin_principal_update', 'admin_principal_disable', 'admin_principal_enable',
  'admin_principal_list', 'admin_token_issue', 'admin_token_revoke', 'admin_token_list', 'admin_token_profile_set',
  'admin_group_create', 'admin_group_update', 'admin_group_delete', 'admin_group_members_set', 'admin_group_list',
  'admin_grant_set', 'admin_grant_remove', 'admin_grant_list', 'admin_access_explain', 'admin_space_members',
  'admin_profile_get', 'admin_spaces_preview', 'admin_audit_query', 'admin_purge', 'admin_webhook_create',
  'admin_webhook_update', 'admin_webhook_delete', 'admin_webhook_list', 'admin_webhook_test', 'admin_connect_guide',
  'admin_agent_connect', 'admin_agent_connection', 'admin_home_space_create', 'admin_settings_get',
  'admin_settings_update', 'migrate_spaces',
];

/** Name of an audited op outside the fixed set (an unknown operation someone tried, say). */
export const UNKNOWN_OP = 'unknown';

const FAMILY_BY_OP: ReadonlyMap<string, OpFamily> = new Map<string, OpFamily>([
  ...Object.entries(FAMILY_OPS).flatMap(([family, ops]) => ops.map((op) => [op, family as OpFamily] as const)),
  ...ADMIN_OPS.map((op) => [op, 'admin'] as const),
  [UNKNOWN_OP, 'other'],
]);

/** The fixed op set of grouped audit (sorted). */
export const KNOWN_OPS: readonly string[] = [...FAMILY_BY_OP.keys()].sort();

/** Family of an operation name; a name outside the fixed set is `other`. */
export function familyOf(op: string): OpFamily {
  return FAMILY_BY_OP.get(op) ?? 'other';
}

/** The fixed outcome codes: `ok` and every error code of the contract. */
export const AUDIT_OUTCOMES: readonly string[] = ['ok', ...ERROR_CODES];
const OUTCOME_SET: ReadonlySet<string> = new Set(AUDIT_OUTCOMES);

/** Polling and page loads, hidden by `hide_polling`. */
export const POLLING_OPS: ReadonlySet<string> = new Set(['handoff_wait', 'handoff_inbox', 'whoami', 'start_here']);

/** Grouped audit covers at most the newest this-many matching rows (`truncated` beyond). */
export const AUDIT_GROUP_SCAN = 10_000;

export interface AuditGroupInput extends Omit<AuditQueryInput, 'cursor' | 'limit'> {
  hidePolling: boolean;
  cursor?: string | undefined;
  limit: number;
}

export interface AuditGroupOut {
  family: OpFamily;
  ops: string[];
  principal: string | null;
  space?: string;
  doc_id?: string;
  doc_title?: string;
  count: number;
  first_ts: number;
  last_ts: number;
  outcomes: string[];
}

export interface AuditGroupsResult {
  groups: AuditGroupOut[];
  hidden_count: number;
  truncated?: true;
  next_cursor?: string;
}

/**
 * The cursor of a grouped page carries the offset into the ordered groups and the id of the newest scanned row of
 * the first page, so every page groups exactly the same rows while new audit rows keep arriving (the admin's own
 * calls among them). Offsets stay below AUDIT_GROUP_SCAN + 1, so one sealed integer holds both.
 */
const OFFSET_SPAN = 16_384;

/**
 * Grouped `admin_audit_query`: the rows `auditQuery` returns under identical filters (unknown principal or space →
 * empty, 0 hidden), at most the newest AUDIT_GROUP_SCAN of them (`truncated` beyond); polling removed first when
 * asked (`hidden_count`), then grouped by (principal, family, logged space, logged doc_id), ordered by `last_ts` desc
 * then the key, never by title, and paged by `limit` groups. `doc_title` only through `readableDocViews` for this
 * caller and only for a live document; the logged id and space stay as logged and are never filled in.
 */
export function auditGroups(ctx: AccessContext, input: AuditGroupInput): AuditGroupsResult {
  const core = ctx.core;
  const params = { ...input, cursor: undefined, limit: undefined, group: true };
  let offset = 0;
  let topId: number | undefined;
  if (input.cursor !== undefined) {
    const v = openCursor(ctx, 'audit_group', input.cursor, params);
    offset = v % OFFSET_SPAN;
    topId = Math.floor(v / OFFSET_SPAN);
  }
  let principalId: string | undefined;
  if (input.principal !== undefined) {
    const p = getPrincipalByName(core.db, core.tenantId, input.principal);
    if (!p) return { groups: [], hidden_count: 0 };
    principalId = p.id;
  }
  let spaceId: string | undefined;
  if (input.space !== undefined) {
    const s = getSpaceBySlug(core.db, core.tenantId, input.space);
    if (!s) return { groups: [], hidden_count: 0 };
    spaceId = s.id;
  }
  const scanned = queryAudit(core.db, {
    principalId,
    op: input.op,
    outcome: input.outcome,
    spaceId,
    docId: input.docId,
    since: input.since,
    until: input.until,
    beforeId: topId === undefined ? undefined : topId + 1,
    limit: AUDIT_GROUP_SCAN + 1,
  });
  const truncated = scanned.length > AUDIT_GROUP_SCAN;
  const rows = scanned.slice(0, AUDIT_GROUP_SCAN);
  const top = topId ?? rows[0]?.id ?? 0;
  let hidden = 0;
  const groups = new Map<string, AuditGroupOut & { opSet: Set<string>; outcomeSet: Set<string> }>();
  for (const r of rows) {
    if (input.hidePolling && POLLING_OPS.has(r.op)) {
      hidden++;
      continue;
    }
    const family = familyOf(r.op);
    const key = JSON.stringify([r.principal_name, family, r.space_slug, r.doc_id]);
    let g = groups.get(key);
    if (!g) {
      g = {
        family,
        ops: [],
        principal: r.principal_name,
        ...(r.space_slug !== null ? { space: r.space_slug } : {}),
        ...(r.doc_id !== null ? { doc_id: r.doc_id } : {}),
        count: 0,
        first_ts: r.ts,
        last_ts: r.ts,
        outcomes: [],
        opSet: new Set(),
        outcomeSet: new Set(),
      };
      groups.set(key, g);
    }
    g.count++;
    if (r.ts < g.first_ts) g.first_ts = r.ts;
    if (r.ts > g.last_ts) g.last_ts = r.ts;
    g.opSet.add(FAMILY_BY_OP.has(r.op) ? r.op : UNKNOWN_OP);
    if (OUTCOME_SET.has(r.outcome)) g.outcomeSet.add(r.outcome);
  }
  const keyOf = (g: AuditGroupOut): string[] => [g.principal ?? '', g.family, g.space ?? '', g.doc_id ?? ''];
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.last_ts !== b.last_ts) return b.last_ts - a.last_ts;
    const ka = keyOf(a);
    const kb = keyOf(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i]! < kb[i]!) return -1;
      if (ka[i]! > kb[i]!) return 1;
    }
    return 0;
  });
  const page = ordered.slice(offset, offset + input.limit);
  const ids = [...new Set(page.map((g) => g.doc_id).filter((id): id is string => id !== undefined))];
  const titles = new Map(
    readableDocViews(ctx, ids)
      .filter((d) => d.deleted_at === null)
      .map((d) => [d.id, d.title]),
  );
  const out: AuditGroupOut[] = page.map(({ opSet, outcomeSet, ...g }) => {
    const title = g.doc_id !== undefined ? titles.get(g.doc_id) : undefined;
    return {
      ...g,
      ops: [...opSet].sort(),
      outcomes: [...outcomeSet].sort(),
      ...(title !== undefined ? { doc_title: title } : {}),
    };
  });
  const next = offset + input.limit < ordered.length ? sealCursor(ctx, 'audit_group', top * OFFSET_SPAN + offset + input.limit, params) : undefined;
  return { groups: out, hidden_count: hidden, ...(truncated ? { truncated: true as const } : {}), ...(next ? { next_cursor: next } : {}) };
}
