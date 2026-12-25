// Migration 0014 (M1, contract 1.21): five new tables with cascading document keys, no change to existing rows.
// Applies on an empty database and on a copy of a 0.4.1 database (schema 13), re-run is a no-op, no doc_links (M2
// was cut); the keys of spec §9.5 are in PRAGMA foreign_key_list and foreign_key_check is empty; a 0.4.1 binary
// refuses the migrated database (the version guard of src/db/migrate.ts, asserted, not bypassed). Purge of a
// document (janitor trash and admin_purge) leaves no read_marks / message_meta / item_links row naming it (item_links
// in either direction), and a purge followed by import(mode:'restore') reusing the id shows no old options, due time
// or link. Retention: marks older than 180 days are never returned and the janitor deletes them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readOpNames } from '../../src/app.js';
import { runDoctor } from '../../src/core/doctor.js';
import { runJanitor } from '../../src/core/janitor.js';
import { loadMigrations, migrate, schemaVersion } from '../../src/db/migrate.js';
import { openDb, type Db } from '../../src/db/open.js';
import { insertItemLinks, linksFrom } from '../../src/store/itemlinks.js';
import { getMessageMeta, setMessageMeta } from '../../src/store/messagemeta.js';
import { deleteReadMarksBefore, getReadMark, READ_MARK_TTL_MS, readMarksOf, setReadMark } from '../../src/store/readmarks.js';
import type { WriteResult } from '../helpers/api.js';
import { plainArchive } from '../helpers/archive.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const M1_TABLES = ['item_links', 'message_meta', 'read_marks', 'space_pins', 'visits'];
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
const dbs: Db[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-m1-'));
});
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
function open(name: string): Db {
  const db = openDb(path.join(dir, name));
  dbs.push(db);
  return db;
}

const tableNames = (db: Db): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const schemaOf = (db: Db) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
/** Every row of every table except the M1 ones, in a stable order (rowid tables by rowid, others by all columns). */
function rowsOutsideM1(db: Db): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const tables = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string; sql: string }[];
  for (const t of tables) {
    if (M1_TABLES.includes(t.name) || /^fts_docs_/.test(t.name)) continue;
    const virtualOrNoRowid = /VIRTUAL TABLE|WITHOUT ROWID/i.test(t.sql);
    out[t.name] = db.prepare(`SELECT * FROM "${t.name}" ORDER BY ${virtualOrNoRowid ? '1' : 'rowid'}`).all();
  }
  return out;
}

/** The migrations of 0.5.0: later ones have tests of their own. */
const M1 = loadMigrations().slice(0, 14);

describe('migration 0014_ui_v2_marks (M1)', () => {
  it('is migration 14, without doc_links (M2 cut)', () => {
    expect(M1.at(-1)).toMatchObject({ version: 14, name: '0014_ui_v2_marks.sql' });
    for (const m of loadMigrations()) expect(m.sql, m.name).not.toMatch(/doc_links/i);
  });

  it('applies on an empty database; a re-run is a no-op; doctor is clean', () => {
    const db = open('empty.db');
    expect(migrate(db, M1)).toEqual(M1.map((m) => m.version));
    expect(schemaVersion(db)).toBe(14);
    for (const t of M1_TABLES) expect(tableNames(db), t).toContain(t);
    expect(tableNames(db)).not.toContain('doc_links');
    const before = schemaOf(db);
    expect(migrate(db, M1)).toEqual([]);
    expect(schemaOf(db)).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(runDoctor(db, { expectedSchemaVersion: 14 })).toEqual({ ok: true, problems: [] });
  });

  it('creates exactly the columns, primary keys, foreign keys (ON DELETE CASCADE on document columns) and indexes of §9.5', () => {
    const db = open('shape.db');
    migrate(db, M1);
    // STRICT tables: a primary-key column is NOT NULL.
    const cols = (t: string) =>
      (db.pragma(`table_info(${t})`) as { name: string; type: string; notnull: number; pk: number }[]).map((c) => [c.name, c.type, c.notnull, c.pk]);
    expect(cols('visits')).toEqual([
      ['principal_id', 'TEXT', 1, 1],
      ['visit_at', 'INTEGER', 1, 0],
      ['prev_visit_at', 'INTEGER', 0, 0],
      ['last_today_at', 'INTEGER', 1, 0],
    ]);
    expect(cols('space_pins')).toEqual([
      ['principal_id', 'TEXT', 1, 1],
      ['space_id', 'TEXT', 1, 2],
      ['ord', 'INTEGER', 1, 0],
    ]);
    expect(cols('read_marks')).toEqual([
      ['principal_id', 'TEXT', 1, 1],
      ['doc_id', 'TEXT', 1, 2],
      ['rev', 'INTEGER', 1, 0],
      ['read_at', 'INTEGER', 1, 0],
    ]);
    expect(cols('message_meta')).toEqual([
      ['doc_id', 'TEXT', 1, 1],
      ['options_json', 'TEXT', 0, 0],
      ['due_at', 'INTEGER', 0, 0],
    ]);
    expect(cols('item_links')).toEqual([
      ['src_doc_id', 'TEXT', 1, 1],
      ['kind', 'TEXT', 1, 2],
      ['target_id', 'TEXT', 1, 3],
      ['ord', 'INTEGER', 1, 0],
    ]);

    const fks = (t: string) =>
      (db.pragma(`foreign_key_list(${t})`) as { table: string; from: string; to: string; on_delete: string }[])
        .map((f) => `${f.from} -> ${f.table}(${f.to}) ON DELETE ${f.on_delete}`)
        .sort();
    expect(fks('visits')).toEqual(['principal_id -> principals(id) ON DELETE NO ACTION']);
    expect(fks('space_pins')).toEqual(['principal_id -> principals(id) ON DELETE NO ACTION', 'space_id -> spaces(id) ON DELETE NO ACTION']);
    expect(fks('read_marks')).toEqual(['doc_id -> documents(id) ON DELETE CASCADE', 'principal_id -> principals(id) ON DELETE NO ACTION']);
    expect(fks('message_meta')).toEqual(['doc_id -> documents(id) ON DELETE CASCADE']);
    expect(fks('item_links')).toEqual(['src_doc_id -> documents(id) ON DELETE CASCADE', 'target_id -> documents(id) ON DELETE CASCADE']);

    const idx = (t: string) =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(t) as { name: string }[]).map(
        (r) => [r.name, (db.pragma(`index_info(${r.name})`) as { name: string }[]).map((c) => c.name)],
      );
    expect(idx('read_marks')).toEqual([['read_marks_principal_read_at', ['principal_id', 'read_at']]]);
    expect(idx('item_links')).toEqual([['item_links_target', ['target_id']]]);
    for (const t of ['visits', 'space_pins', 'message_meta']) expect(idx(t), t).toEqual([]);

    // item_links.kind is one of message | doc (foreign keys off for this check only, no documents exist here).
    db.pragma('foreign_keys = OFF');
    const link = db.prepare("INSERT INTO item_links (src_doc_id, kind, target_id, ord) VALUES ('x', ?, 'y', 1)");
    expect(() => link.run('proposal')).toThrow(/CHECK/);
    link.run('message');
    link.run('doc');
    db.exec('DELETE FROM item_links');
    db.pragma('foreign_keys = ON');
  });

  it('applies on a copy of a 0.4.1 database without changing any existing row; foreign_key_check is empty', async () => {
    const h = await startHarness();
    try {
      const w = buildWorld(h);
      await seedOld(w);
      // A 0.4.1 database: the populated world without the five M1 tables at user_version 13. Its schema equals a
      // database migrated by the 13 migrations of 0.4.1 (checked), so the copy is what a 0.4.1 server leaves behind.
      const copy = path.join(dir, 'copy-0.4.1.db');
      h.core.db.exec(`VACUUM INTO '${copy}'`);
      const old = open('copy-0.4.1.db');
      old.pragma('foreign_keys = OFF');
      for (const t of M1_TABLES) old.exec(`DROP TABLE ${t}`);
      // Migration 0015 came later.
      old.exec('DROP TABLE rules_approvals; ALTER TABLE tenants DROP COLUMN rules_filled_at');
      old.pragma('user_version = 13');
      old.pragma('foreign_keys = ON');
      const ref = open('ref-0.4.1.db');
      migrate(ref, loadMigrations().slice(0, 13));
      expect(schemaOf(old)).toEqual(schemaOf(ref));

      const before = rowsOutsideM1(old);
      expect(before.documents!.length).toBeGreaterThan(3);
      expect(before.handoff_messages!.length).toBeGreaterThan(0);
      expect(migrate(old, M1)).toEqual([14]);
      expect(schemaVersion(old)).toBe(14);
      expect(rowsOutsideM1(old)).toEqual(before);
      for (const t of M1_TABLES) expect((old.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n, t).toBe(0);
      expect(tableNames(old)).not.toContain('doc_links');
      expect(old.pragma('foreign_key_check')).toEqual([]);
      expect(runDoctor(old, { expectedSchemaVersion: 14 }).problems).toEqual([]);
      expect(migrate(old, M1)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('a 0.4.1 binary (13 migrations) refuses the migrated database: the version guard holds', () => {
    const db = open('guard.db');
    migrate(db, M1);
    const v041 = loadMigrations().slice(0, 13);
    expect(() => migrate(db, v041)).toThrow('database schema 14 is newer than code (13)');
    expect(schemaVersion(db)).toBe(14);
    for (const t of M1_TABLES) expect(tableNames(db)).toContain(t);
  });
});

/** Some ordinary 0.4.1 content: documents, a revision, a message with a reply, a deleted document. */
async function seedOld(w: World): Promise<void> {
  const helper = w.client('alice-helper');
  const a = await helper.call<WriteResult>('write', { space: 'shared', path: 'notes/a.md', content: '# A\n\none\n', message: 'a' });
  await helper.call('write', { space: 'shared', path: 'notes/a.md', content: '# A\n\ntwo\n', expected_rev: 1, message: 'a2' });
  const b = await helper.call<WriteResult>('write', { space: 'shared', path: 'notes/b.md', content: '# B\n', message: 'b' });
  await helper.call('delete', { id: b.doc!.id });
  expect(a.doc).toBeDefined();
  const sent = await helper.call<{ message: { id: string } }>('handoff_send', { to: 'alphabot', title: 'Weekly numbers', body: 'Please check.' });
  await w.client('alphabot').call('handoff_send', { to: 'alice-helper', reply_to: sent.message.id, title: 'Re: Weekly numbers', body: 'Done.' });
}

describe('M1 rows live and die with their document (ON DELETE CASCADE)', () => {
  let h: Harness;
  let w: World;
  beforeEach(async () => {
    h = await startHarness();
    w = buildWorld(h);
  });
  afterEach(async () => {
    expect(h.doctor()).toEqual({ ok: true, problems: [] });
    expect(h.logs.filter((l) => l.includes('janitor step failed'))).toEqual([]);
    await h.close();
  });

  const db = () => h.core.db;
  const count = (sql: string, ...params: unknown[]) => (db().prepare(sql).get(...params) as { n: number }).n;
  /** Rows of the three document-keyed M1 tables that name `id` (item_links as source and as target). */
  const naming = (id: string) => ({
    read_marks: count('SELECT count(*) AS n FROM read_marks WHERE doc_id = ?', id),
    message_meta: count('SELECT count(*) AS n FROM message_meta WHERE doc_id = ?', id),
    item_links: count('SELECT count(*) AS n FROM item_links WHERE src_doc_id = ? OR target_id = ?', id, id),
  });
  const none = { read_marks: 0, message_meta: 0, item_links: 0 };

  async function write(space: string, p: string): Promise<string> {
    const r = await w.client('alice-helper').call<WriteResult>('write', { space, path: p, content: `# ${p}\n`, message: p });
    return r.doc!.id;
  }

  /** M1 rows around `victim`: marks of two principals, meta, links from it, to it and between two others. */
  function seedRows(victim: string, a: string, b: string): void {
    const now = h.clock.now();
    for (const p of [w.principals.alice.id, w.principals['alice-helper'].id]) {
      setReadMark(db(), p, victim, 1, now);
      setReadMark(db(), p, a, 1, now);
    }
    setMessageMeta(db(), victim, { options: ['Yes', 'No'], due_at: now + DAY });
    setMessageMeta(db(), a, { options: null, due_at: now + DAY });
    insertItemLinks(db(), victim, [{ kind: 'doc', id: a }]);
    insertItemLinks(db(), a, [{ kind: 'message', id: victim }, { kind: 'doc', id: b }]);
    insertItemLinks(db(), b, [{ kind: 'doc', id: victim }]);
    expect(naming(victim)).toEqual({ read_marks: 2, message_meta: 1, item_links: 3 });
  }
  /** What must survive: the rows that do not name the victim. */
  function expectOthersKept(a: string, b: string): void {
    expect(count('SELECT count(*) AS n FROM read_marks WHERE doc_id = ?', a)).toBe(2);
    expect(getMessageMeta(db(), a)).toMatchObject({ options: null });
    expect(linksFrom(db(), a)).toEqual([{ kind: 'doc', id: b }]);
    expect(linksFrom(db(), b)).toEqual([]);
    expect(db().pragma('foreign_key_check')).toEqual([]);
  }

  it('the janitor trash purge removes the marks, meta and links (both directions) of the purged document', async () => {
    // handoff has a trash retention; shared keeps its trash forever (a and b stay live there).
    const victim = await write('handoff', 'victim.md');
    const a = await write('shared', 'a.md');
    const b = await write('shared', 'b.md');
    seedRows(victim, a, b);
    await w.client('alice-helper').call('delete', { id: victim });
    // Soft delete keeps everything (restore brings the document back with its rows).
    expect(naming(victim)).toEqual({ read_marks: 2, message_meta: 1, item_links: 3 });
    h.clock.advanceDays(31);
    expect(runJanitor(h.core, { readOps: readOpNames() }).purged).toBe(1);
    expect(count('SELECT count(*) AS n FROM documents WHERE id = ?', victim)).toBe(0);
    expect(naming(victim)).toEqual(none);
    expectOthersKept(a, b);
  });

  it('admin_purge removes the marks, meta and links (both directions) of the purged document', async () => {
    const victim = await write('shared', 'victim.md');
    const a = await write('shared', 'a.md');
    const b = await write('shared', 'b.md');
    seedRows(victim, a, b);
    const out = await w.client('alice').call<{ scope: string }>('admin_purge', { id: victim, reason: 'test' });
    expect(out).toMatchObject({ scope: 'document' });
    expect(naming(victim)).toEqual(none);
    expectOthersKept(a, b);
  });

  it('a purge followed by import(mode:restore) reusing the id shows no old options, due time, link or mark', async () => {
    const importAs = async (space: string) => {
      const res = await fetch(`${h.url}/api/v1/import?space=${space}&mode=restore`, {
        method: 'POST',
        headers: { authorization: `Bearer ${w.tokens.alice}`, 'content-type': 'application/gzip' },
        body: await plainArchive({ 'reused.md': '# Reused\n' }, space),
      });
      expect(res.status).toBe(200);
      return (db().prepare('SELECT id FROM documents WHERE space_id = (SELECT id FROM spaces WHERE slug = ?)').get(space) as { id: string }).id;
    };
    const id = await importAs('imported-one');
    const a = await write('shared', 'a.md');
    const b = await write('shared', 'b.md');
    seedRows(id, a, b);
    await w.client('alice').call('admin_purge', { id, reason: 'test' });
    expect(naming(id)).toEqual(none);
    expect(await importAs('imported-two')).toBe(id);
    expect(naming(id)).toEqual(none);
    expect(getMessageMeta(db(), id)).toBeUndefined();
    expect(linksFrom(db(), id)).toEqual([]);
    expect(getReadMark(db(), w.principals.alice.id, id, h.clock.now())).toBeUndefined();
    expectOthersKept(a, b);
  });

  it('retention: marks older than 180 days are never returned, and the janitor deletes exactly those', async () => {
    const fresh = await write('shared', 'fresh.md');
    const edge = await write('shared', 'edge.md');
    const stale = await write('shared', 'stale.md');
    const alice = w.principals.alice.id;
    const now = h.clock.now();
    setReadMark(db(), alice, fresh, 1, now - DAY);
    setReadMark(db(), alice, edge, 1, now - READ_MARK_TTL_MS + 60_000);
    setReadMark(db(), alice, stale, 1, now - READ_MARK_TTL_MS - 60_000);
    expect(READ_MARK_TTL_MS).toBe(180 * DAY);
    // Before the janitor runs (as after restoring an old backup): the getters already ignore the stale mark.
    expect(getReadMark(db(), alice, stale, h.clock.now())).toBeUndefined();
    expect(getReadMark(db(), alice, edge, h.clock.now())).toMatchObject({ doc_id: edge, rev: 1 });
    expect(readMarksOf(db(), alice, h.clock.now()).map((m) => m.doc_id)).toEqual([fresh, edge]);
    expect(count('SELECT count(*) AS n FROM read_marks')).toBe(3);

    expect(runJanitor(h.core, { readOps: readOpNames() }).readMarks).toBe(1);
    expect((db().prepare('SELECT doc_id FROM read_marks ORDER BY read_at DESC').all() as { doc_id: string }[]).map((r) => r.doc_id)).toEqual([fresh, edge]);
    expect(runJanitor(h.core, { readOps: readOpNames() }).readMarks).toBe(0);

    // Two minutes later the edge mark is past the horizon: hidden at once, deleted by the next pass.
    h.clock.advance(120_000);
    expect(readMarksOf(db(), alice, h.clock.now()).map((m) => m.doc_id)).toEqual([fresh]);
    expect(runJanitor(h.core, { readOps: readOpNames() }).readMarks).toBe(1);
    expect(deleteReadMarksBefore(db(), h.clock.now() - READ_MARK_TTL_MS)).toBe(0);
    expect(readMarksOf(db(), alice, h.clock.now()).map((m) => m.doc_id)).toEqual([fresh]);
  });
});
