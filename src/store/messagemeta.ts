// Options and due time of a message (migration 0014, table message_meta), SQL only, no access checks.
// Message content written by the sender in the send transaction; it goes with the message document by
// ON DELETE CASCADE.
import type { Db } from '../db/open.js';

export interface MessageMeta {
  options: string[] | null;
  due_at: number | null;
}

interface MetaRow {
  doc_id: string;
  options_json: string | null;
  due_at: number | null;
}

const toMeta = (r: MetaRow): MessageMeta => ({ options: r.options_json === null ? null : (JSON.parse(r.options_json) as string[]), due_at: r.due_at });

/** Stores the meta of a message document; nothing is stored when both fields are null. */
export function setMessageMeta(db: Db, docId: string, meta: MessageMeta): void {
  if (meta.options === null && meta.due_at === null) {
    db.prepare('DELETE FROM message_meta WHERE doc_id = ?').run(docId);
    return;
  }
  db.prepare(
    `INSERT INTO message_meta (doc_id, options_json, due_at) VALUES (?, ?, ?)
     ON CONFLICT (doc_id) DO UPDATE SET options_json = excluded.options_json, due_at = excluded.due_at`,
  ).run(docId, meta.options === null ? null : JSON.stringify(meta.options), meta.due_at);
}

export function getMessageMeta(db: Db, docId: string): MessageMeta | undefined {
  const r = db.prepare('SELECT doc_id, options_json, due_at FROM message_meta WHERE doc_id = ?').get(docId) as MetaRow | undefined;
  return r ? toMeta(r) : undefined;
}

/** Meta of several message documents (ids without meta are absent from the map). */
export function messageMetaOf(db: Db, docIds: readonly string[]): Map<string, MessageMeta> {
  const out = new Map<string, MessageMeta>();
  const stmt = db.prepare('SELECT doc_id, options_json, due_at FROM message_meta WHERE doc_id = ?');
  for (const id of new Set(docIds)) {
    const r = stmt.get(id) as MetaRow | undefined;
    if (r) out.set(id, toMeta(r));
  }
  return out;
}
