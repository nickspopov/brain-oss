// The manage area's API (W10): `jump` (spec §9.3.8, the palette and Search), `catalog` (§9.3.9, the pickers of
// Audit and Connect) and the grouped `admin_audit_query` (contract 1.23). The existing admin ops are in api/client.ts.
import { ApiError, call } from './client';
import type { AuditFilter } from './types';

// ---------------------------------------------------------------- jump (§9.3.8)

/** A document hit: the compact preview only (title · place · age · snippet); no tags, no author (round 4). */
export interface JumpDoc {
  id: string;
  space: string;
  path: string;
  title: string;
  updated_at: string;
  snippet?: string;
  /** 1.27: the conversation of a message; absent on documents. */
  thread_id?: string;
}
export interface JumpConversation {
  thread_id: string;
  title: string;
  participants: [string, string];
  space: string;
}
export interface JumpPerson {
  name: string;
  display_name: string;
  kind?: 'human' | 'agent' | 'system';
  external: boolean;
  disabled?: true;
}
export interface JumpSpace {
  slug: string;
  name: string;
  kind?: 'home';
  archived?: true;
}
export interface JumpOut {
  docs: JumpDoc[];
  conversations: JumpConversation[];
  people: JumpPerson[];
  spaces: JumpSpace[];
}

/** One query across kinds; each kind ≤ `limit` (default 5). No counts, no cursor: "Search document text" is `search`. */
export const jump = (input: { query: string; limit?: number }) => call<JumpOut>('jump', { query: input.query.slice(0, 200), ...(input.limit ? { limit: input.limit } : {}) });

// ---------------------------------------------------------------- catalog (§9.3.9)

export type OpFamily = 'read' | 'write' | 'review' | 'mail' | 'profile' | 'orientation' | 'admin' | 'sign_in' | 'other';
export interface CatalogOut {
  ops: { name: string; family: OpFamily; effect: 'read' | 'write' | 'admin' }[];
  families: { family: OpFamily; ops: string[] }[];
  /** Only with the admin capability. */
  outcomes?: string[];
  harnesses: string[];
  transports: string[];
  roles: { role: string; ladder: string }[];
  review_modes: string[];
  trust: string[];
}

export const catalog = () => call<CatalogOut>('catalog', {});

// ---------------------------------------------------------------- grouped audit (1.23)

export interface AuditGroup {
  family: OpFamily;
  ops: string[];
  principal: string | null;
  space?: string;
  doc_id?: string;
  /** Only when the caller can read that document now. */
  doc_title?: string;
  count: number;
  first_ts: string;
  last_ts: string;
  outcomes: string[];
}
export interface AuditGroupsOut {
  entries: [];
  groups: AuditGroup[];
  hidden_count: number;
  truncated?: true;
  next_cursor?: string;
}

/** `admin_audit_query({group: true})`: the same rows folded (at most the newest 10,000 matching). */
export const auditGroups = (input: AuditFilter & { hide_polling: boolean; cursor?: string; limit?: number }) =>
  call<AuditGroupsOut>('admin_audit_query', { ...input, group: true });

/** The server does not know the op (or an input field): an older server. */
export function isUnknown(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'not_found' || err.code === 'invalid_input');
}
