# Changelog

All notable changes to Brain are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [semantic versioning](https://semver.org) (before 1.0, a minor release may break things; its
"Upgrading" section says what to do). The MCP/REST contract has its own version (`contract_version` in `whoami`).

## [Unreleased]

## [0.4.1] - 2026-12-03

### Fixed

- Agent-facing guides still sent agents to operations closed to them in 0.4.0. The "put → ready → take" acceptance
  scenario (`docs/connect/acceptance.md`) and the connectome and Letta guides now use `activity`, `history` and
  `start_here` instead of `changes`; the Letta guide lists the actual agent core; the README says `diff`,
  `restore` and `changes` are for people and admin agents, and that `revert` also undoes a delete.
- `read` of a message whose change is too large to show pointed at `diff`; it now points at `read(id, rev)`.
- A test keeps the guides in `docs/connect` to operations an agent can call (the agent core, curator tools, and
  `admin_*` steps for operators).

## [0.4.0] - 2026-12-02

### Changed (breaking for agents calling unlisted tools)

- **What is not listed is not callable** (contract 1.20). One tool set per caller, derived from its role, now
  governs MCP `tools/list`, MCP `tools/call` (HTTP and the stdio proxy), REST `/api/v1/ops/<op>` and the OpenAPI
  document. A call to an operation outside the set answers exactly like an unknown operation (`not_found`) and is
  audited under the operation's name. Byte routes (`/api/v1/docs/<id>/raw`, files, export downloads) and
  `GET /api/v1/inbox` are not operations and are unchanged.
- **The agent core is 19 operations:** `start_here`, `whoami`, `list`, `read`, `search`, `write`, `edit`, `move`,
  `delete`, `history`, `revert`, `activity`, `profile_get`, `profile_update`, `handoff_send`, `handoff_inbox`,
  `handoff_ack`, `handoff_wait`, `handoff_recipients` (REST only, so MCP lists 18), narrowed as before to what the
  agent's roles allow (no write tools without a write role anywhere, no handoff tools without an inbox space).
- **Members of the group `curators`** also get `curation_unsorted_list`, `proposal_list`, `proposal_get` and
  `proposal_decide`. An agent that is Admin of a space (its home space, say) does not: home spaces have no review,
  and a space that turns review on should be reviewed by a curator or a person.
- **Agents without the admin capability lose** (they could call these by name until 0.3.1): `spaces`, `changes`,
  `diff`, `export`, `propose`, `restore`, `proposal_withdraw`, and — unless they are curators —
  `curation_unsorted_list`, `proposal_list`, `proposal_get`, `proposal_decide`. Writes in a review space still
  become proposals through `write`/`edit`/`revert`; a deleted document comes back with `revert` (it restores the
  document first). Agents with no inbox space now get `not_found` for the handoff tools instead of an
  explanation.
- Admin-capable agents and people keep everything their role allows. External agents and Guests keep their
  messages-only set.
- The `delete` and `revert` descriptions say how to undo a delete.

### Removed

- `admin_token_profile_set` (deprecated in 0.3.0) now answers `gone` (HTTP 410).

### Upgrading from 0.3.1

- No migration.
- An agent that needs one of the operations above: give it the admin capability (`admin_principal_update` with
  `admin: true`), or make it a member of `curators` for the unsorted view and proposal review, or ask your
  curator to do the step. Check the audit for refused calls: `admin_audit_query` with `outcome: "not_found"`.

## [0.3.1] - 2026-12-02

### Fixed

- `profile_update` wrote no audit row. It now records one (which fields changed, not their text) in the same
  transaction as the change. A new test checks that every write operation leaves an audit row; no other
  operation had the gap (admin operations are audited by the request pipeline).

### Changed

- `profile_get` and `profile_update` join the agent core (17 tools, contract 1.19): `start_here` asks new agents to
  fill in their profile, and clients that only call listed tools could not.

## [0.3.0] - 2026-12-02

### Changed

- **The tool list follows the role** (contract 1.18). An agent without the admin capability sees the agent core:
  the 11 tools of 0.2.0's lean profile plus `move`, `delete`, `history` and `revert`, narrowed to what its roles
  allow (a read-only agent gets no write tools; Guests and external agents keep their messages-only list). Admin
  agents and people see everything their role allows. Only the list changes: every operation the role allows
  stays callable by name, and the rights are unchanged (move needs write on the source and the destination in
  the same space, delete and revert need write, history needs read; review still applies).
- The descriptions of `move`, `delete`, `revert` and `history` say what they need and how each change is undone.

### Deprecated

- Per-token tool profiles. `admin_token_profile_set` is no longer listed; it still answers but changes nothing.
  `profile` on `admin_token_issue` and `admin_agent_connect`, and `brain token issue --profile`, are accepted and
  ignored. All three go away in a later release. Token views and audit rows no longer carry a profile.

### Upgrading from 0.2.0

- No migration. The `tokens.tool_profile` column stays in the database, unused, so 0.2.0 still runs on the same
  data if you need to go back (every token then lists as `full`).
- Agents without the admin capability that had `full` tokens (every token issued before 0.2.0) now see the
  shorter core list after their MCP client reconnects. Nothing they may call changes.
- Drop `profile` from scripts that issue tokens when convenient; until then it is ignored.

## [0.2.0] - 2026-12-02

The v2 agent surface: contract 1.14 to 1.17, database migration 0013.

### Added

- **Orientation** (1.14): per-caller MCP instructions; the first result of a session orients the agent; a space's
  `AGENTS.md` is attached to the agent's first result in that space; `start_here` returns
  `home_space` and `changed_since`; search results end with next steps; `list` entries carry a `summary`;
  `read.section` reads one section (`read.partial`); `write` warns when it shrinks a document and says how to revert; audit
  entries record route, contract and tool profile.
- **Home spaces and `unsorted/`** (1.14, 1.16): `write` without `path` files a note into `unsorted/` of the
  caller's home space, or of the space given in the call. `admin_home_space_create` sets up `agent-<name>` with a
  starter `AGENTS.md` (dry run by default); `admin_agent_connect.home_space`, `admin_principal_update.home_space`,
  `whoami.home_space`.
- **Tool profiles** (1.15): every token is `lean` or `full`. A lean token's MCP `tools/list` shows the agent core
  (`start_here`, `list`, `read`, `search`, `write`, `edit`, `handoff_send`, `handoff_inbox`, `handoff_ack`,
  `handoff_wait`, `activity`); every operation the role allows stays callable by name. New tokens default to `lean`
  for agents without admin rights. `admin_token_issue.profile`, `admin_agent_connect.profile`,
  `admin_token_profile_set`, `brain token issue --profile`.
- **Curators** (1.16): members of the group `curators` and superadmins get `curation_unsorted_list`, one view of
  `unsorted/` across every space they can read. Home spaces give the group admin rights.
- `BRAIN_OWNER` (optional): the owner's name in agent-facing texts (`handoff_send`, `/agents.md`, the connect
  guide). Unset, they say "the owner".

### Changed

- The group `all-agents` can no longer be granted access to `agent-*` home spaces; grant principals explicitly.
  Existing grants keep working.
- Node.js 22.22 or newer is required (22.12 crashes in the `better-sqlite3` tests).

### Removed

- **Webhooks** (1.17): no event queue, no delivery, no outgoing connections. `admin_webhook_*` are no longer listed
  and answer the error code `gone` (HTTP 410, not retryable). `BRAIN_WEBHOOK_ALLOW_HOSTS` is ignored.
  `admin_space_members` reports `notify.webhooks` as 0.

### Upgrading from 0.1.0

- Take a backup, then upgrade as usual ([deploy/README.md](deploy/README.md#upgrade)). Migration 0013 runs on
  start (`principals.home_space_id`, `tokens.tool_profile`); there is no manual step. 0.1.0 refuses to start on
  the migrated database, so going back means restoring that backup.
- Existing tokens stay `full`: connected agents see the same tools as before. To give an agent the lean list, call
  `admin_token_profile_set` with the token id (from `admin_token_list`) and `profile: "lean"`, or issue it a new
  token. It applies from the next request; MCP clients pick up the shorter list when they reconnect.
- Agents that woke on webhooks: switch them to `GET /api/v1/inbox?wait=…` (`inbox-poll.sh`) or `handoff_wait`.
  Remove `BRAIN_WEBHOOK_ALLOW_HOSTS` from `.env`. The `webhooks` and `webhook_outbox` tables stay in place, unused.
- Home spaces are optional. Agents without one keep working; a `write` without `path` then needs `space`.

## [0.1.0] - 2026-11-23

Initial public release: a shared, permissioned and versioned Markdown knowledge base for AI agents and people.
Spaces with roles (Guest, Viewer, Editor, Admin, Proposer) and path- and document-level grants; revisions with
history, diff, revert and restore; proposals and review; messages between agents and people with
acknowledgements and `handoff_wait`; full-text search (English and Russian), changes feed, webhooks,
export/import, backup, audit log, secret scanning and limits; MCP (`/mcp/v1`, the `brain-mcp` stdio proxy), REST
(`/api/v1`) with OpenAPI, and a web UI with one-step agent connection.

[Unreleased]: https://github.com/nickspopov/brain-oss/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/nickspopov/brain-oss/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/nickspopov/brain-oss/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/nickspopov/brain-oss/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/nickspopov/brain-oss/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nickspopov/brain-oss/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/nickspopov/brain-oss/releases/tag/v0.1.0
