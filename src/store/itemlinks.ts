// Links a sender attached to a message (migration 0014, table item_links), SQL only, no access checks.
// Both kinds point at document ids (a `message` target is the message's document). Links are stored as the sender
// chose them, in order, and resolved for every reader at read time (core/related.ts); they go with either document
// by ON DELETE CASCADE.
import type { Db } from '../db/open.js';

export type ItemLinkKind = 'message' | 'doc';

export interface ItemLink {
  kind: ItemLinkKind;
  id: string;
}

export interface ItemLinkRow extends ItemLink {
  src_doc_id: string;
  ord: number;
}

/** Stores the links of a source document in the given order (ord 1..n); a repeated (kind, id) keeps its first place. */
export function insertItemLinks(db: Db, srcDocId: string, links: readonly ItemLink[]): void {
  const stmt = db.prepare('INSERT OR IGNORE INTO item_links (src_doc_id, kind, target_id, ord) VALUES (?, ?, ?, ?)');
  links.forEach((l, i) => stmt.run(srcDocId, l.kind, l.id, i + 1));
}

/** Stored links of one source document, in stored order. */
export function linksFrom(db: Db, srcDocId: string): ItemLink[] {
  return db.prepare('SELECT kind, target_id AS id FROM item_links WHERE src_doc_id = ? ORDER BY ord, kind, target_id').all(srcDocId) as ItemLink[];
}

/** Stored links of several source documents, each list in stored order (sources without links are absent). */
export function linksFromMany(db: Db, srcDocIds: readonly string[]): Map<string, ItemLink[]> {
  const out = new Map<string, ItemLink[]>();
  for (const id of new Set(srcDocIds)) {
    const links = linksFrom(db, id);
    if (links.length > 0) out.set(id, links);
  }
  return out;
}
