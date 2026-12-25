// Approved revisions of a space's root AGENTS.md: SQL only (core/rules.ts holds the meaning).
import type { Db } from '../db/open.js';

export type RulesBasis = 'admin' | 'legacy';

export interface RulesApprovalRow {
  doc_id: string;
  rev: number;
  basis: RulesBasis;
  strict: 0 | 1;
  approved_by: string | null;
  approved_at: number;
}

export function putRulesApproval(db: Db, row: RulesApprovalRow): void {
  db.prepare(
    'INSERT OR REPLACE INTO rules_approvals (doc_id, rev, basis, strict, approved_by, approved_at) VALUES (@doc_id, @rev, @basis, @strict, @approved_by, @approved_at)',
  ).run(row);
}

export function clearRulesApprovals(db: Db, docId: string): void {
  db.prepare('DELETE FROM rules_approvals WHERE doc_id = ?').run(docId);
}

/** An approval with its approver's name and the text it is about. */
export interface RulesApprovalView extends RulesApprovalRow {
  approver_name: string | null;
  content_hash: string;
}

/** The approvals whose bodies still exist, newest revision first. */
export function rulesApprovals(db: Db, docId: string): RulesApprovalView[] {
  return db
    .prepare(
      `SELECT ra.*, p.name AS approver_name, r.content_hash FROM rules_approvals ra
       JOIN revisions r ON r.doc_id = ra.doc_id AND r.rev = ra.rev
       LEFT JOIN principals p ON p.id = ra.approved_by
       WHERE ra.doc_id = ? AND r.purged_at IS NULL ORDER BY ra.rev DESC`,
    )
    .all(docId) as RulesApprovalView[];
}

/** Approvals do not follow documents into another space. */
export function clearRulesApprovalsOfSpace(db: Db, spaceId: string): void {
  db.prepare('DELETE FROM rules_approvals WHERE doc_id IN (SELECT id FROM documents WHERE space_id = ?)').run(spaceId);
}

export function rulesFilledAt(db: Db, tenantId: string): number | null {
  return (db.prepare('SELECT rules_filled_at AS t FROM tenants WHERE id = ?').get(tenantId) as { t: number | null }).t;
}

export function setRulesFilledAt(db: Db, tenantId: string, at: number): void {
  db.prepare('UPDATE tenants SET rules_filled_at = ? WHERE id = ?').run(at, tenantId);
}
