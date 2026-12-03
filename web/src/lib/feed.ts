// Proposal and audit helpers: proposal statuses and refusals, stale heads, audit filters in the URL. The feed part of
// this file (filters in the URL, "needs attention") moved to pages/activity/filter.ts with All activity (W9); the rest
// goes with its screens (W7 proposals, W10 audit), and then the file is removed (spec §10.1).
import { ApiError } from '../api/client';
import type { AuditEntry, AuditFilter, ConflictCurrent, Proposal } from '../api/types';
import { tx } from '../i18n';

// ---------------------------------------------------------------- proposals

export const PROPOSAL_STATUS_LABEL: Record<Proposal['status'], string> = {
  ...tx.feed.status,
};

export type ProposalStatusFilter = Proposal['status'] | 'all';

export function proposalFilterFromParams(p: URLSearchParams): { status: ProposalStatusFilter; space?: string; mine: boolean } {
  const raw = p.get('status');
  const status: ProposalStatusFilter = raw === 'accepted' || raw === 'rejected' || raw === 'withdrawn' || raw === 'all' ? raw : 'open';
  const space = p.get('space')?.trim();
  return { status, ...(space ? { space } : {}), mine: p.get('mine') === '1' };
}

/**
 * Who can accept: the server checks itself (the `admin` role on the path, not one's own, executable → only
 * a human); the UI merely explains refusals that are obvious in advance, so as not to show a button that certainly won't work.
 */
export function acceptBlocker(p: Proposal, me: { name: string; kind: string }): string | null {
  if (p.status !== 'open') return tx.feed.alreadyDecided;
  if (p.author.name === me.name) return tx.feed.ownProposal;
  if (p.human_required && me.kind !== 'human') return tx.feed.humanOnly;
  return null;
}

/**
 * A `conflict` response to accepting: the document's head has moved on. It can only be accepted
 * explicitly on top of the revision the human saw (`expected_rev`).
 */
export function staleHead(err: unknown): ConflictCurrent | null {
  if (!(err instanceof ApiError) || err.code !== 'conflict') return null;
  const cur = err.details?.current as ConflictCurrent | undefined;
  return cur && typeof cur.rev === 'number' ? cur : null;
}

// ---------------------------------------------------------------- audit

const AUDIT_KEYS = ['principal', 'op', 'outcome', 'space', 'doc_id', 'since', 'until'] as const;

export function auditFilterFromParams(p: URLSearchParams): AuditFilter {
  const f: AuditFilter = {};
  for (const k of AUDIT_KEYS) {
    const v = p.get(k)?.trim();
    if (v) f[k] = v;
  }
  return f;
}

export function auditParams(f: AuditFilter): URLSearchParams {
  const p = new URLSearchParams();
  for (const k of AUDIT_KEYS) {
    const v = f[k];
    if (v) p.set(k, v);
  }
  return p;
}

/** `datetime-local` (local time without a zone) → ISO UTC for the server; empty or garbage → `undefined`. */
export function localToIso(v: string): string | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** ISO → a `datetime-local` value in local time. */
export function isoToLocal(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A short audit `detail` line (it contains neither content nor tokens). */
export function auditDetailText(e: AuditEntry): string {
  if (!e.detail) return '';
  return Object.entries(e.detail)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

export function outcomeTone(outcome: string): 'ok' | 'warn' | 'danger' {
  if (outcome === 'ok') return 'ok';
  if (outcome === 'not_found' || outcome === 'forbidden' || outcome === 'unauthenticated' || outcome === 'secret_detected') return 'danger';
  return 'warn';
}
