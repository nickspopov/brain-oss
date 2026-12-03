// admin_audit_query: the audit log for investigations, admin capability only.
import { z } from 'zod';
import { auditGroups, auditQuery, OP_FAMILIES } from '../../core/audit.js';
import { invalidInput } from '../../core/errors.js';
import { defineOp } from '../define.js';
import { CursorSchema, IdSchema, IsoTime, SlugSchema, toIso } from '../types.js';
import { ADMIN, ADMIN_ISOLATION, NameSchema } from './common.js';

const AuditEntrySchema = z.object({
  id: z.number().int(),
  ts: IsoTime,
  principal: z.string().nullable(),
  token_id: z.string().nullable(),
  via: z.string(),
  op: z.string(),
  outcome: z.string(),
  space: z.string().nullable(),
  doc_id: z.string().nullable(),
  rev: z.number().int().nullable(),
  request_id: z.string().nullable(),
  ip: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});

const AuditGroupSchema = z.object({
  family: z.enum(OP_FAMILIES),
  ops: z.array(z.string()),
  principal: z.string().nullable(),
  space: z.string().optional(),
  doc_id: z.string().optional(),
  doc_title: z.string().optional(),
  count: z.number().int(),
  first_ts: IsoTime,
  last_ts: IsoTime,
  outcomes: z.array(z.string()),
});

function timeOf(v: string | undefined, field: string): number | undefined {
  if (v === undefined) return undefined;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw invalidInput(field, 'Expected an ISO 8601 time.');
  return ms;
}

export const adminAuditQueryOp = defineOp({
  name: 'admin_audit_query',
  summary: 'Query the audit log: one row per call, including reads and refusals (admin).',
  description:
    'Returns audit rows newest first: who (principal, token), when, via which adapter, which operation, the outcome ' +
    '("ok" or the error code), the space/document/revision touched, request_id, IP and a small detail (for search: ' +
    'the query and the number of results). Failed authentications have no principal. Document contents and tokens ' +
    'are never in the audit. Filters: principal (name), op, outcome, space (slug), doc_id, since/until (ISO time). ' +
    'Paginate with cursor (next_cursor). With group: true the same rows (at most the newest 10,000 matching, ' +
    'truncated: true beyond) come as groups instead of entries (entries is then empty): one group per principal, ' +
    'operation family, logged space and logged document, with the operations, count, first and last time and the ' +
    'outcomes; doc_title only when you can read that document now. hide_polling (only with group: true) leaves out ' +
    'polling calls (handoff_wait, handoff_inbox, whoami, start_here) and counts them in hidden_count.',
  input: z
    .object({
      principal: NameSchema.optional(),
      op: z.string().min(1).max(64).optional(),
      outcome: z.string().min(1).max(64).optional(),
      space: SlugSchema.optional(),
      doc_id: IdSchema.optional(),
      since: z.string().max(64).optional(),
      until: z.string().max(64).optional(),
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(500).optional(),
      group: z.boolean().optional().describe('Group the rows (1.23): see the description. Default false: one entry per call.'),
      hide_polling: z.boolean().optional().describe('Only with group: true. Leave out polling calls; their number is hidden_count.'),
    })
    .strict(),
  output: z.object({
    entries: z.array(AuditEntrySchema),
    next_cursor: z.string().optional(),
    /** Grouped output only (group: true). */
    groups: z.array(AuditGroupSchema).optional(),
    hidden_count: z.number().int().optional(),
    truncated: z.literal(true).optional(),
  }),
  ...ADMIN,
  idempotent: false,
  handler: (ctx, i) => {
    if (i.group !== true) {
      if (i.hide_polling !== undefined) throw invalidInput('hide_polling', 'hide_polling needs group: true.');
    } else {
      const g = auditGroups(ctx, {
        principal: i.principal,
        op: i.op,
        outcome: i.outcome,
        space: i.space,
        docId: i.doc_id,
        since: timeOf(i.since, 'since'),
        until: timeOf(i.until, 'until'),
        hidePolling: i.hide_polling === true,
        cursor: i.cursor,
        limit: i.limit ?? 100,
      });
      return {
        entries: [],
        groups: g.groups.map((x) => ({ ...x, first_ts: toIso(x.first_ts), last_ts: toIso(x.last_ts) })),
        hidden_count: g.hidden_count,
        ...(g.truncated ? { truncated: true as const } : {}),
        ...(g.next_cursor !== undefined ? { next_cursor: g.next_cursor } : {}),
      };
    }
    const r = auditQuery(ctx, {
      principal: i.principal,
      op: i.op,
      outcome: i.outcome,
      space: i.space,
      docId: i.doc_id,
      since: timeOf(i.since, 'since'),
      until: timeOf(i.until, 'until'),
      cursor: i.cursor,
      limit: i.limit ?? 100,
    });
    return { ...r, entries: r.entries.map((e) => ({ ...e, ts: toIso(e.ts) })) };
  },
  render: (o) => {
    const more = o.next_cursor ? `\nMore: cursor ${o.next_cursor}` : '';
    if (o.groups) {
      const lines = o.groups.map(
        (g) =>
          `${g.last_ts} ${g.principal ?? '-'} ${g.family} ${g.count}x ${g.ops.join(',')} ${g.outcomes.join(',')}` +
          `${g.space ? ` ${g.space}` : ''}${g.doc_id ? ` ${g.doc_id}` : ''}`,
      );
      if (o.hidden_count) lines.push(`${o.hidden_count} polling calls hidden.`);
      if (o.truncated) lines.push('Only the newest 10,000 matching calls are grouped.');
      return lines.join('\n') + more;
    }
    return (
      o.entries
        .map((e) => `${e.ts} ${e.principal ?? '-'} ${e.via} ${e.op} ${e.outcome}${e.space ? ` ${e.space}` : ''}${e.doc_id ? ` ${e.doc_id}` : ''}`)
        .join('\n') + more
    );
  },
  isolation: ADMIN_ISOLATION,
});
