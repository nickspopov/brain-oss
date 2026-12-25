-- Which revisions of a space's root AGENTS.md are its working rules (contract 1.28): those a space admin wrote or
-- approved. Rows go when the document is moved away or restored by someone else; the newest one whose body is not purged
-- is in force. approved_by is null for the rows of the one-time fill below.
--   admin   written, accepted or approved by a space admin
--   legacy  the head at the time of the fill, in a space where no admin had written its rules: in force, shown as unapproved
--   strict  a person, or an author whose trust is admin, stands behind the whole text: what an executable space asks for
CREATE TABLE rules_approvals (
  doc_id       TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  rev          INTEGER NOT NULL,
  basis        TEXT NOT NULL CHECK (basis IN ('admin', 'legacy')),
  strict       INTEGER NOT NULL CHECK (strict IN (0, 1)),
  approved_by  TEXT REFERENCES principals(id),
  approved_at  INTEGER NOT NULL,
  PRIMARY KEY (doc_id, rev)
) STRICT;

-- The fill needs roles, so it runs in code at the first start (core/rules.ts), once: this is its marker.
ALTER TABLE tenants ADD COLUMN rules_filled_at INTEGER;
