// Proposal and audit helpers of lib/feed.ts. The feed-filter tests moved with All activity to
// activity-filter.test.ts (W9; each old assertion is listed against its new one in W9-NOTES).
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client';
import type { AuditEntry, Proposal } from '../src/api/types';
import { acceptBlocker, auditDetailText, auditFilterFromParams, auditParams, isoToLocal, localToIso, outcomeTone, proposalFilterFromParams, staleHead } from '../src/lib/feed';

const prop = (over: Partial<Proposal> = {}): Proposal => ({
  id: 'P',
  space: 's',
  path: 'p.md',
  base_rev: 1,
  content_hash: 'h',
  size: 1,
  message: '',
  author: { name: 'alphabot', kind: 'agent', trust: 'limited' },
  status: 'open',
  created_at: '',
  human_required: false,
  ...over,
});

describe('proposals', () => {
  it('status filter defaults to open; unknown values fall back', () => {
    expect(proposalFilterFromParams(new URLSearchParams(''))).toEqual({ status: 'open', mine: false });
    expect(proposalFilterFromParams(new URLSearchParams('status=all&space=x&mine=1'))).toEqual({ status: 'all', space: 'x', mine: true });
    expect(proposalFilterFromParams(new URLSearchParams('status=evil')).status).toBe('open');
  });

  it('explains obvious refusals: decided, own, human-only for a non-human', () => {
    const me = { name: 'alice', kind: 'human' };
    expect(acceptBlocker(prop(), me)).toBeNull();
    expect(acceptBlocker(prop({ status: 'accepted' }), me)).toMatch(/already been decided/);
    expect(acceptBlocker(prop({ author: { name: 'alice', kind: 'human', trust: 'admin' } }), me)).toMatch(/your own proposal/);
    expect(acceptBlocker(prop({ human_required: true }), me)).toBeNull();
    expect(acceptBlocker(prop({ human_required: true }), { name: 'alice-assistant', kind: 'agent' })).toMatch(/only a person/);
  });

  it('staleHead reads the current head only from a conflict', () => {
    const cur = { rev: 7, content_hash: 'x', author: { name: 'a', kind: 'agent', trust: 'trusted' }, updated_at: '' };
    expect(staleHead(new ApiError(409, { code: 'conflict', message: '', retryable: false, details: { reason: 'stale_proposal', current: cur } }))?.rev).toBe(7);
    expect(staleHead(new ApiError(409, { code: 'conflict', message: '', retryable: false, details: { reason: 'stale_proposal' } }))).toBeNull();
    expect(staleHead(new ApiError(403, { code: 'forbidden', message: '', retryable: false }))).toBeNull();
    expect(staleHead(new Error('x'))).toBeNull();
  });
});

describe('audit', () => {
  it('filter round-trips through the address', () => {
    const f = auditFilterFromParams(new URLSearchParams('principal=alphabot&op=read&evil=1&since=2026-11-01T00:00:00.000Z'));
    expect(f).toEqual({ principal: 'alphabot', op: 'read', since: '2026-11-01T00:00:00.000Z' });
    expect(auditParams(f).toString()).toBe('principal=alphabot&op=read&since=2026-11-01T00%3A00%3A00.000Z');
  });

  it('local time ↔ ISO', () => {
    expect(localToIso('')).toBeUndefined();
    expect(localToIso('nonsense')).toBeUndefined();
    const iso = localToIso('2026-11-01T09:30')!;
    expect(isoToLocal(iso)).toBe('2026-11-01T09:30');
    expect(isoToLocal(undefined)).toBe('');
  });

  it('detail text and outcome tone', () => {
    const e = { detail: { query: 'plan', results: 3, list: [1] } } as unknown as AuditEntry;
    expect(auditDetailText(e)).toBe('query: plan · results: 3 · list: [1]');
    expect(auditDetailText({ detail: null } as AuditEntry)).toBe('');
    expect(outcomeTone('ok')).toBe('ok');
    expect(outcomeTone('not_found')).toBe('danger');
    expect(outcomeTone('conflict')).toBe('warn');
  });
});
