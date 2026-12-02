-- Brain v2 surface (contract 1.14+).
-- home_space_id: the principal's home space; a path-less `write` files into its `unsorted/`.
-- tool_profile: which tools `tools/list` advertises for this token (`full` = today's list, `lean` = the agent core).
-- Every existing token stays `full`; only the listing changes, never what a call may do.
ALTER TABLE principals ADD COLUMN home_space_id TEXT REFERENCES spaces(id);
ALTER TABLE tokens ADD COLUMN tool_profile TEXT NOT NULL DEFAULT 'full' CHECK (tool_profile IN ('full', 'lean'));
