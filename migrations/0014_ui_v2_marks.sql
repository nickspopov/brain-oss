-- Brain UI v2, migration M1 (contract 1.21): five new tables, no change to existing rows. One-way for the binary:
-- a 0.4.1 server refuses this database (user_version newer than its code); the way back is fixing forward or
-- restoring the pre-upgrade backup.
--
-- Three personal tables, keyed only by the authenticated principal (persons only; never read or written for agents):
--   visits      the last two Today visits and the time of the last today({mark_visit:true}) (30-minute rule);
--               one row per person, overwritten.
--   space_pins  private pins of spaces, ordered by ord; kept until unpinned.
--   read_marks  the last revision of a document read completely, and when; retention: the janitor deletes marks
--               with read_at older than 180 days, and every getter ignores them before that.
-- Two mail tables, message content written by the sender in the send transaction:
--   message_meta  options and due time of a message document.
--   item_links    links chosen by the sender (kind message|doc, both document ids), resolved for every reader.
--
-- Every document column references documents(id) ON DELETE CASCADE: the rows of a document go in the same
-- statement that deletes it (janitor trash purge and admin_purge), whatever code path deletes it, so a document id
-- freed by a purge and reused by import(mode:'restore') never inherits them.
CREATE TABLE visits (
  principal_id   TEXT PRIMARY KEY REFERENCES principals(id),
  visit_at       INTEGER NOT NULL,
  prev_visit_at  INTEGER,
  last_today_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE space_pins (
  principal_id  TEXT NOT NULL REFERENCES principals(id),
  space_id      TEXT NOT NULL REFERENCES spaces(id),
  ord           INTEGER NOT NULL,
  PRIMARY KEY (principal_id, space_id)
) STRICT;

CREATE TABLE read_marks (
  principal_id  TEXT NOT NULL REFERENCES principals(id),
  doc_id        TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  rev           INTEGER NOT NULL,
  read_at       INTEGER NOT NULL,
  PRIMARY KEY (principal_id, doc_id)
) STRICT;
CREATE INDEX read_marks_principal_read_at ON read_marks (principal_id, read_at);

CREATE TABLE message_meta (
  doc_id        TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  options_json  TEXT,
  due_at        INTEGER
) STRICT;

CREATE TABLE item_links (
  src_doc_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('message', 'doc')),
  target_id   TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ord         INTEGER NOT NULL,
  PRIMARY KEY (src_doc_id, kind, target_id)
) STRICT;
CREATE INDEX item_links_target ON item_links (target_id);
