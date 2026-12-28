# Changelog

All notable changes to Brain are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [semantic versioning](https://semver.org) (before 1.0, a minor release may break things; its
"Upgrading" section says what to do). The MCP/REST contract has its own version (`contract_version` in `whoami`).

## [Unreleased]

## [0.10.1] - 2026-12-28

A clearer hint (contract 1.29 unchanged; no migration).

### Changes by default

- Creating a document in a member's folder of a space with messages now points everyone who can write to that member to
  `handoff_send`, whatever the role. Before, a Viewer was told to ask for `propose` and a Guest that the path is not
  available. For everyone else the answer is as it was.

## [0.10.0] - 2026-12-28

Mail goes by membership: one rule instead of document rights (contract 1.29; no migration).

### Changes by default

What behaves differently after the upgrade without anyone changing a setting.

- **In a space with messages every member can write to every other member, and answer.** A member has a role on the space
  itself, any role from Guest to Admin, given personally or through a named group. The superadmin is a member of every
  such space. Before, sending needed `write`, so Viewers and Proposers got mail they could not answer, and members
  through a group and a superadmin without a role of their own could not receive.
- **Review does not apply to messages.** `review_mode` and the Proposer role are about documents only.
- **Access to single documents or folders is not membership**: no mail there in either direction. This ends two special
  cases: `write` on somebody's folder let its holder write to that person, and a grant on a folder with one's own name
  let its holder receive.
- **Only `handoff_send` creates something in a member's folder.** A new document there by `write`, an upload,
  `import --plain` or a proposal is refused; before, it became a message. Moves, restores and archive imports are as they
  were.
- The path of a message ends in a random part (`2026-12-28-title-3f9a1c02.md`).
- The To picker names a recipient's manager only if you can write to that person too.
- Web UI: adding a member, connecting an agent and turning messages on say whom the new member can write to.

### Upgrading

- **Look at who has a role in your spaces with messages.** Each of them can now write to everyone there, without review,
  and two who can write to each other can ask each other for secrets. If someone should only read, use a space without
  messages.
- Scripts that create mail with `write` need `handoff_send`.
- `brain-admin migrate-spaces` names everyone who gets mail through the merge, also through a group. It still refuses a
  project with review on, inbox members who are Proposers of the project, and those with `write` in the inbox who are
  only Viewers of the project.

### Security

- `handoff_send` told someone with access to one document of a space which names are members there, and suggested close
  ones. Without membership every name now gets the same answer.
- A message moved into the folder of a Guest or an external agent could be read by it.
- `secret_open` did more work for a name that exists than for one that does not.
- The counter at the end of a message path (`-2`) told a sender that somebody else had sent the same title to the same
  person that day.

## [0.9.1] - 2026-12-26

A privacy fix in the web UI (contract 1.28 unchanged; no migration).

### Changes by default

- Web UI: the line shown after a delete, a move, a rename, or after creating a space, an agent or a person no longer names
  the item ("The document is in the trash. You can restore it from there.").

### Security

- Web UI: that line was kept in the browser's history with the title, path or name in it. After a log out and a login as
  someone else in the same tab, Back could show it to a person who may not see the document. The history now holds only a
  code and at most a revision number, and entries left by earlier versions are not shown.

## [0.9.0] - 2026-12-25

Space rules come from people who may set them, and arrive before the result (contract 1.28; one migration, one way).

### Changes by default

What behaves differently after the upgrade without anyone changing a setting.

- **Agents follow the `AGENTS.md` a space admin wrote or approved**, not simply the newest text. Anyone with `write` can
  still edit the file: until an admin approves the new revision, agents get the one in force, with one line that a newer
  one waits. A new `AGENTS.md` by someone else in a space without rules is not delivered as rules until it is approved.
- **What waits is listed on Today** for the space's admins; "Read and approve" opens the document with "Approve this text"
  below its whole text. Agents with the admin role use `space_rules_approve`.
- **An admin's action approves only what it cannot bring along unseen**: a whole text, an edit of approved text, a revert
  to text approved before, a proposal made on the revision in force. Edits on unapproved text, moves, restores and
  imports wait for approval. In an executable space only a person approves text that came from others.
- **Only a space admin can delete, move or erase rules in force**, and `AGENTS.md` does not expire.
- **Attached space rules come before the result** over MCP, also in the structured result (`attached_rules`,
  `rules_notes`), so a client that cuts long output at the end keeps them. The result itself is unchanged.
- **Paths that are not valid Unicode are refused** with `invalid_input` (see Security).
- Web UI: table columns marked `:-:` or `--:` are centred or right-aligned; `~text~` is struck through (`~/notes`, `~5`
  and `a~b~c` stay as they are); quotes that start with `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]`
  are callouts; headings of level 4 to 6 no longer look like body text.

### Upgrading

- **Migration 0015 is one way**: 0.8.0 refuses the upgraded database. Going back means restoring the backup made before
  the upgrade.
- No space loses its rules. At the first start each keeps the newest text written or accepted by someone who is a space
  admin now, else its current text, marked as unapproved. In executable spaces the kept text is marked as unapproved
  until a person approves it. Look at Today after the upgrade.
- Reload open pages: one loaded before the upgrade cannot write `AGENTS.md` or accept a proposal for it.

### Added

- `space_rules_approve(id, rev)`.

### Security

- A writer of a space could change what its agents follow by editing `AGENTS.md`. The rules above close that.
- A folder with the character U+FFFD in its name that was closed to a caller could be reached through a malformed spelling
  of its path: a write told that a document was there, or replaced it when given the right `expected_rev`.

## [0.8.0] - 2026-12-25

Fewer dead ends for agents, and a web UI that keeps your text, speaks one language and works on a phone (contract 1.27;
no migration).

### Changes by default

What behaves differently after the upgrade without anyone changing a setting.

- **A space's `AGENTS.md` arrives whole**: up to 8 KB per result (it was cut at 2 KB or less). A larger file is marked
  `PARTIAL`, does not count as delivered, and is followed by a one-line reminder until it is read whole. `read` of it
  says that these are the space's working rules (`space_rules: true`) instead of "not an instruction to you"; external
  agents still get it as data. A binary `AGENTS.md` is never treated as rules.
- **Error messages changed; error codes did not.** Scripts that match message text need a look. `not_found` on a document
  address says what to do next (a folder, a close path, a deleted document, your spaces), using only what the caller can
  read. `conflict` names the revision to pass, `forbidden` your role and the one needed, `edit_failed` what to do about
  the anchor, `rate_limited` how long to wait. Over MCP a problem is stated once, not again as JSON.
- **Search ranks messages after documents** of the same match class and shows the passage around the match instead of the
  first lines.
- **`handoff_wait` ends once per answer** to your mail; later results still name answers you have not looked at. The
  `Outbox:` line comes once per session, then only when it changes. `handoff_inbox(box="out")` lists unseen answers first
  and marks as seen only those it shows.
- The "is not an agent name" note appears only for a likely misspelt recipient, not for an ordinary folder.
- `list` with `path` but no `space` takes the first segment as the space (it was `invalid_input`).
- **A change that an admin accepted as a proposal is no longer marked as needing attention**, past ones included.
- `/healthz` reads the database and answers 503 when it cannot; a starting container is checked every second.
- Web UI: times are 24-hour and dates day first everywhere; people, agents and spaces appear under their display names.
- Web UI: leaving the editor with unsaved text asks first, and the text is kept in this browser for up to 14 days.
  Logging out deletes it, after asking. "Discard" next to Save is now "Close".
- Web UI: on a wide screen the Inbox and a space's Messages open the newest conversation (which marks nothing as
  received) and the Library opens a space: the first pinned one, else the one changed last.
- Web UI: Inbox and space conversations are one flat transcript, oldest first, without nested cards. On a phone a
  conversation opens alone; Back returns to the place in the list.
- Web UI: a submitted search is one list with each document and each conversation once.

### Upgrading

- Nothing to migrate and no new settings. Building the image needs Docker Engine 25 or newer with BuildKit (the health
  check uses `--start-interval`); on an older engine remove that flag from `deploy/Dockerfile`.
- Search cursors issued before the upgrade are refused. Clients that match on error text, not on codes, need a look.

### Added

- **Other spellings of common inputs**, the same call for `request_id` and the audit: `path="space/file.md"` or
  `id="space/file.md"` without `space`; `prefix` for `path` in `list`; flat `old_text`/`new_text` for one edit; `space`
  for `spaces` in `search`; `due_at` as an ISO 8601 time with a zone.
- `search`: `match`, `missing_words` and `thread_id` per result; without results `searched_spaces` and a `suggestion`.
  `jump.docs[].thread_id`.
- `handoff_wait`: `open` and `newest.rev`. `handoff_inbox`: `outbox_answered`.
- `details.retry_after_seconds` with every 429 (and `Retry-After` over REST), `details.your_role` with `forbidden`. The
  `brain` CLI says how many seconds to wait.
- The orientation and `secret_detected` mention `brain secret request`.
- Web UI: every conversation has its own address; folder addresses and links into other spaces open; a secret link that
  does not work shows a page.
- Web UI: one readable diff for proposals, History and save conflicts; Save, Close and the save state stay in view.

### Fixed

- Web UI, phone: an opened message or revision is what you see, not something below the list; the search field has a row
  of its own; People shows who waits for you; old items on Today keep their buttons.
- Web UI: text typed while a save was running is no longer lost; an expired session shows the login page; Markdown
  markers are readable in the dark editor; Today names each conversation once.

### Security

- **Hidden documents stay hidden in side effects.** A `write` or `propose` onto a document the caller cannot read answers
  like one onto a free path until the last check; hidden changes no longer move a space up in the orientation or silence
  the misspelt-recipient note.
- Stored paths with unusual characters are quoted and escaped in server sentences, so a file name cannot pass for text of
  the server.

## [0.7.0] - 2026-12-21

Media (contract 1.26, REST only; no migration: classification is lazy, from the bytes).

### Upgrading

- Nothing to migrate. New optional settings: `BRAIN_UPLOAD_INFLIGHT_MB` (default 64) and `BRAIN_PDF_INLINE` (default 0;
  keep it off until the browsers' PDF viewers are checked). File uploads now need a `Content-Length` header.

### Added

- **`GET /api/v1/docs/{id}/media?rev=`** (`doc_media`): class (`image`, `svg`, `video`, `html`, `html_active`, `pdf`,
  `none`), MIME, image width/height and `inline` of the bytes of one revision.
- **`GET /api/v1/docs/{id}/raw?inline=1`**: images (PNG, JPEG, GIF, WebP within 16384 px a side and 40 MP), SVG, MP4/WebM
  video and static HTML are served inline under a sandboxing CSP; PDF only with `BRAIN_PDF_INLINE=1` (default 0); any
  other class gets the attachment answer as without the flag.
- **`GET /api/v1/files/{space}/{path}`** (`file_get`, for Markdown embeds): the live document at a path, guarded as
  `read` (missing, hidden and deleted are the same `not_found`), redirected (302, no-store) to its head revision's
  inline body.
- **Range, HEAD and ETag on `raw`**: one range answers 206 (or 416), several or malformed ones the full body;
  `If-Range` against the ETag `"<content hash>"`. Bodies are streamed from disk, never read whole for serving.
- `BRAIN_UPLOAD_INFLIGHT_MB` (default 64) and `BRAIN_PDF_INLINE` (default 0).
- New file uploads store the classified MIME (display only).
- **Web UI: files in the page.** Read shows an uploaded image or SVG (with a lightbox) and video from `doc_media`; static
  HTML opens in a new tab at `/view/{id}?rev=` under a banner, in an `<iframe sandbox="">`; scripted HTML and PDF (with
  `BRAIN_PDF_INLINE` off) are downloads. The type shown is the classified one.
- **Web UI: Markdown embeds.** `![alt](path)` of a file in the same space (relative or `/` from the space root) loads
  through `/api/v1/files/`; `.mp4`/`.webm` become a video (`preload="none"`); at most 20 embeds per document, the rest
  are links; a failed load shows the alt text. External images stay links.
- **Web UI: drag-and-drop and paste upload.** Files dropped on a space in Library upload one after another with a status
  each, the size limit checked first; an existing path is only replaced through the revision-checked replace. Files
  dropped on or pasted into the editor upload next to the document (a free `name-2`…`name-9` if taken) and insert a
  link at the cursor; writers whose edits go to review are told uploads need direct write access.

### Security

- **Inline type comes only from the requested revision's bytes, read from offset 0** (also for a Range): a stored or
  imported MIME, or another revision of the same document, can never make bytes inline or unsandboxed. Type,
  disposition and CSP are derived together from the class; HTML with script, event handlers, `javascript:`, frames,
  embeds, forms or `meta http-equiv` is download only.
- **Upload capacity is reserved before the body is read**: `PUT /api/v1/files` needs a `Content-Length` (else
  `invalid_input`), above `BRAIN_MAX_FILE_MB` is `too_large`, and beyond `BRAIN_UPLOAD_INFLIGHT_MB` in the process or two
  uploads per principal is `rate_limited` — all without reading a body byte. A body must arrive within 120 s; the
  reservation is released once, on response or disconnect.
- **Body streams are capped**: 16 at once in the process and 4 per principal (`rate_limited`), an idle stream is closed
  after 60 s.
- Every `raw` answer, Range, HEAD and 416 included, comes after authorization and writes its audit row (`range: true`,
  or `range: "unsatisfiable"`); a read counts towards read marks only when the whole head body is sent.
- Web UI: embedded media is kept by the sanitiser only with a `src` under `/api/v1/files/` (or a `data:` image), and
  a video only with `src`, `controls` and `preload`; embed paths are normalised and encoded per segment, so a path can
  neither leave its space nor reach another route.

## [0.6.1] - 2026-12-21

Fixes from the security review of 0.6.0's secret channels and client CLI. Contract 1.25 and the database are unchanged;
no migration.

### Security

- **Client CLI: keystore credentials are bound to their server.** A keyring item is keyed by the credentials file, the
  server's origin and the profile name, and stores that origin and name next to the token; an item for another server
  or profile, an unreadable one or one saved by 0.6.0 is refused (exit 3) before any request. Replacing a profile with a
  login to another server writes the new item, then the credentials file, then removes the old item, so an interrupted
  replacement never sends one server's token to the other.
- **Client CLI: sensitive fields never come from flags.** Fields marked `x-brain-sensitive`, and `password`,
  `new_password`, `current_password`, `secret` and `token` for servers without the mark, are no longer shown in op help
  or accepted as flags in any form (exit 2, the value is never printed); `brain call --input` still refuses them.
- **Secret operations: validation errors name no caller-supplied keys.** An unknown property of a `secret_*` request is
  reported (and audited) as one fixed `input: unknown field`, never by its name, so a secret pasted as a property name
  can't reach the response, the database or a backup.
- **Secret sinks: the destination is checked again before anything is staged.** At install every path rule runs again
  before the lock or the stage is created, the parent is held open and re-verified around every create, and the last
  check stays right before the publish: a parent that became a symlink, a git work tree or group-writable while
  waiting receives no write at all (exit 5).

### Fixed

- `brain secret request`: a failure to clean up after the secrets were installed is reported as installed (exit 0, or 7
  without the server's confirmation) with a warning naming what was left, never as "nothing was written". No message
  suggests retrying: a new request is needed if anything is missing.
- Sender page `/secrets/:id`: the fields and every copy of the values are cleared when the page is left, when the
  request expires while the page is open (a Send in flight then sends nothing) and on every final error; after a send
  the page says the receiver installs and confirms on its side.
- Sender page: an expired, used or unknown link shows "This request has expired or was already used. Ask the receiver
  for a new one." (the same page for every such link).

### Upgrading

- Client CLI with the Linux keyring: run `brain login` once again (items saved by 0.6.0 are not used any more; remove
  them with `secret-tool clear service brain-cli profile <name>`). Profiles in the credentials file are unchanged.

## [0.6.0] - 2026-12-21

Contract 1.24 → 1.25 (additive: the `secret_*` operations, `kind` on their parties, OpenAPI `x-brain-*` fields and the
`X-Brain-Render: text` request header). The database is unchanged, no migration. Secret channels live in process
memory only, so a restart drops any open request.

### Added

- **Client CLI `brain`** (`cli/`, its own package). One file, `brain.mjs`, attached to each GitHub release with a
  checksum and a GitHub artifact attestation (`gh attestation verify brain.mjs -R nickspopov/brain-oss`); Node.js 22,
  nothing to install. It has `login`, `logout`, `whoami`, `help` and `--version`, with profiles (origin, token,
  extra header names) kept in the OS keystore (`secret-tool` on Linux) or in a `0600` credentials file, and
  `BRAIN_URL`/`BRAIN_TOKEN`/`BRAIN_HEADERS` as for `brain-mcp`. The token is read from stdin or a hidden prompt, never
  from the command line; requests go only to the profile's https origin (http only on loopback), and a redirect is never
  followed (exit 3). See [docs/cli.md](docs/cli.md).
- The audit records REST calls of the client CLI (header `X-Brain-Client: cli/<version>` with a bearer token) with
  route `cli`.
- **Secret channels (server, contract 1.25).** `secret_open`, `secret_get`, `secret_list`, `secret_send`,
  `secret_wait`, `secret_ack` and `secret_cancel` (REST only): a receiver asks exactly one sender for named secrets,
  sealed in the sender's client with HPKE for the receiver's one-time key. Brain keeps the names, the public key and
  the ciphertext in memory only, until the receiver acks or the request expires (60–3600 s); a restart drops every
  channel. Who may exchange: both must be able to mail each other (`handoff_recipients` in both directions), checked
  at open, at send and on every read and wait; when that stops holding the channel closes for both. The sender
  restates the receiver and the names, and the server compares them with the request. Waits, acks and the receiver's
  cancel work only with the token that opened the channel. Names follow one strict rule (`^[A-Z_][A-Z0-9_]{0,63}$`,
  no reserved environment names, nothing that looks like a key). These operations are `ephemeral`: no `request_id`,
  no idempotency row and no generic audit row; each state change writes one metadata-only audit row (names, parties,
  outcome as the receiver's claim), never values or ciphertext. Every principal has them, externals and Guests
  included; MCP does not list them.
- **Client CLI: the operations of your token.** `brain ops` lists what MCP `tools/list` lists for the same token
  (`--all` adds REST-only operations, labelled `[rest]`); `brain <op> --field value …` and `brain call <op> --input
  file.json|-` call any of them and print the text MCP would return (`--json`: the REST envelope). Operations that
  return a credential (`admin_token_issue`, `admin_agent_connect`), inputs that set a sensitive field (a password) and
  `secret_*` are refused before anything is sent. CI checks the listing against `tools/list` for every role. See
  [docs/cli.md](docs/cli.md#operations).
- **Contract 1.25, for clients:** OpenAPI operations carry `x-brain-adapters` (where they are listed),
  `x-brain-credential: true` when the answer is a credential, and input fields that carry a password
  `x-brain-sensitive: true` (also in MCP input schemas). `POST /api/v1/ops/{name}` with `X-Brain-Render: text` answers
  `{"ok": true, "content": [...]}` with the text blocks of the MCP `tools/call` result for the same call; errors keep
  the error envelope.
- **Secret sender page `/secrets/:id`** and a Today card **Secret requests**. The page is a separate, minimal bundle
  (no React, no Markdown; every server string is shown as text) served only at that URL with its own strict CSP: only
  its own script and stylesheet (SRI), fetch only to `secret_get`/`secret_send`/`secret_cancel`, Trusted Types with no
  policy, no framing, `no-store`. It shows who receives (name, display name, internal or external with the owner label,
  manager) before the names, takes one masked field per name (a pasted `NAME='value'` `.env` fills them; any name not
  requested is refused), re-reads the request and refuses if the receiver, the names or the state changed, then seals
  in the browser (HPKE, `@hpke/core` 1.10.1) and clears the fields. Values are single-line only (a pasted value with
  a line break is refused); multi-line values are planned for v2. Decline closes the request. The Today card lists
  open requests where you are the sender, with Send and Decline; Guest-only people use the link the receiver's CLI
  prints. `secret_get`/`secret_list` parties now include `kind` (`human` or `agent`).
- **`brain secret`** in the client CLI: `request`, `send`, `pending`, `status`, `cancel`, `decline`. The receiver
  names the sender, the secret names and where they go (`--into env:<file>` or `files:<dir>`), and waits; the sender
  restates the receiver and the names (`send <id> --to … --name …`), which the CLI compares with the request before it
  reads any value from stdin (strict `NAME='value'` lines) or hidden prompts. Values are sealed on the sender's machine
  with HPKE (RFC 9180; `@hpke/core` 1.10.1, the CLI's one runtime dependency, bundled into `brain.mjs`) for a
  non-extractable one-time key of the receiver, and installed create-only and atomically: a `0600` file published by
  `link`, or a `0700` directory by one `rename`, never in a git work tree, a synced folder or a group-writable path.
  Fixed-text errors, no diagnostic reports, refused under the inspector or heap/CPU/report flags. Exit codes of their
  own (4 cancelled or declined, 5 sink, 6 decrypt or names, 7 installed but not confirmed, 8 channel lost or server
  unreachable, 9 expired): see [docs/cli.md](docs/cli.md#secret-channels-brain-secret).

### Fixed

- Secret request ids never start with `-` (found before release: 1 in 64 ids was read as an option by
  `brain secret send`).

### Upgrading

- The admin CLI's `bin` entry is renamed from `brain` to **`brain-admin`** (same program, `dist/src/cli.js`), so that
  `brain` is the client CLI. If you used `npm link`, run it again and call `brain-admin …` where you called `brain …`.
  `node dist/src/cli.js …` in the container and `npm run brain -- …` in a checkout are unchanged. Operator texts
  (`admin_purge`, the spaces migration preview, the deploy README) now name `brain-admin`.
- Secret values: single-line only in this release; multi-line values (PEM, JSON keys) are planned.

## [0.5.3] - 2026-12-11

Contract 1.23 → 1.24 (one optional output field); the database is unchanged, no migration.

### Added

- **Task lists in documents.** GFM task items (`- [ ]`, `- [x]`, `- [X]`, also `*`, `+` and numbered items, nested
  and in quotes) render as real checkboxes in Read and in previews, with the item text as the label and no bullet in
  front. `[ ]` in code and in the middle of a sentence stays text.
- **Toggle a task from Read.** Where your write would commit (Editor or Admin on that document, no review), a click or
  Space flips exactly that item's marker in the source and saves it as an ordinary revision ("Toggle task: …") with
  `expected_rev`. If the document changed meanwhile, nothing is written: the box goes back, the document reloads and a
  short note says so. Viewers, review or Proposer paths, old revisions, proposals and truncated bodies show the boxes
  disabled. Agents keep editing markdown; no new operation.
- `read.write_route` (contract 1.24, people only): `commit` or `propose`, what a write of the document by the caller
  would do now; absent when the caller cannot write it, and always absent for agents.

## [0.5.2] - 2026-12-04

Web UI only. Contract 1.23 and the database are unchanged; no migration.

### Fixed

- Avatar initials use letters and digits only: "Ops (resident)" shows OR, not "O(".

### Changed

- README screenshots show UI v2, taken from the synthetic demo seed (`npm run screenshots:fleet`).

## [0.5.1] - 2026-12-04

Fixes from the 0.5.0 acceptance run, all in the web UI. Contract 1.23 and the database are unchanged; no migration.

### Fixed

- **No write call to find out what the server offers.** The UI checked for pinned spaces by calling
  `space_pin` with invalid input on every load of `/` and `/library`; it now reads `whoami.contract_version`
  (1.21 or later), as the rest of the UI does. Loading Today or Library makes no write call.
- **"Since your last visit" notes in words.** A mail line showed its raw arguments (`1 · 0 · 1796387710734`); it
  now reads "1 message sent, 1 received, until 14:00".
- **Previews are plain text.** Inline markdown (`**bold**`, links, code marks) is taken out of one-line previews on
  Today, agent and person pages, the ⌘K palette and the Inbox list, by one shared helper.
- **An unknown principal** (`/people/<name>` for a name that does not exist) shows a not-found page and makes no
  admin calls.
- **Display names in prose.** Today's sentences, waiting rows, rail and the people pages name principals by their
  display name ("Coder wrote in …"), with the handle as the tooltip, through one shared formatter.

## [0.5.0] - 2026-12-04

UI v2 and its API: contract 1.20 → 1.23, database migration 0014 (M1). One release for what was planned as four
(0.5.0–0.8.0), so it holds every step of the contract at once.

### Added

- **A new web UI** on design tokens (light and dark, desktop and phone). **Today** (`/`) is the home screen: what
  waits for you (mail to you, proposals you can decide and, for curators, unsorted notes older than 14 days) in
  one ranked list, "Since your last visit" as sentences with routine changes folded, agent activity, and a quiet
  state that is never empty. **Library** (spaces, pinned spaces, agent homes grouped), **Read** and **History**
  (with a summary by author and week), **People & agents** with a page per agent or person, **threads** (`/c/:id`),
  **All activity**, a **⌘K palette** and a Search tab, and **Manage** (task list, Connect in three steps, Audit as a
  question with grouped answers). Old addresses (`/feed`, `/proposals`, `/handoff`, `/admin/…`) redirect to the new
  screens; `/inbox` stays as the full list of mail, including mail in spaces where you are only a Guest.
- **New operations for people (contract 1.21–1.23).** All eight are REST-only and `requires: human`; no agent —
  plain, curator or admin-capable — and no Guest-only caller gets them (they answer `not_found` like unknown
  operations):
  - 1.21: `today` (ranked waiting list and visit marker), `space_pin` (pin or unpin a space for yourself; offered
    to read-only people too), `recents` (what you read and what changed since);
  - 1.22: `digest` (events grouped into sentences, routine marked), `conversations` (thread index),
    `conversation_get` (one thread with bodies and links);
  - 1.23: `jump` (one search across documents, conversations, people and spaces; compact previews) and `catalog`
    (finite sets for pickers).
- **Additive fields on existing operations.** `handoff_send` input `options`, `due_at`, `related_to` (output
  unchanged; refused as `invalid_input` together with `request_id`), echoed as `options`, `due_at`, `related` on
  `handoff_inbox` messages and `read.handoff`; `read.you_read_rev` and `read.new_since_you_read` (people only);
  `spaces[].kind`, `home_of`, `pinned`, `pin_order` (values filled for people only: every agent's `spaces` output is
  unchanged); `history` input/output `summary`; `admin_audit_query` input `group`, `hide_polling` and output
  `groups`, `hidden_count`, `truncated` (grouped answers only).
- **Personal state for people** (migration 0014): which document you last read completely and at which revision
  (kept 180 days), your last two visits to Today, and your pinned spaces. Only you see them, from your session or
  your own token; not your agents, not admins, not exports or audit details. Agents neither read nor write them.

### Unchanged

- **The agent core.** A plain agent's tool names are the same as in 0.4.1 on every adapter (MCP 18, REST 19);
  curator and external/Guest tool sets are unchanged. `handoff_wait` and `start_here` are unchanged.
  Access rules, grants and visibility are unchanged.

### Upgrading from 0.4.1

- **Take a backup first** (`deploy/backup.sh` or `brain backup`, [deploy/README.md](deploy/README.md#upgrade)).
  Migration **0014** (`migrations/0014_ui_v2_marks.sql`) runs on start: five new tables (`visits`, `space_pins`,
  `read_marks`, `message_meta`, `item_links`), no change to existing rows. Read marks are kept 180 days (the
  janitor removes older ones); visits and pins are kept until overwritten or unpinned.
- **The migration is one-way.** 0.4.1 refuses to start on the migrated database ("schema … is newer than code"),
  and that guard must not be bypassed. The only way back to 0.4.1 is to restore the backup taken before the
  upgrade, losing every change made since (documents, mail, grants, audit and the new personal state). Otherwise
  fix forward with a later 0.5.x release.
- Backups now also contain the personal reading record above; keep them as private as the server
  ([deploy/README.md](deploy/README.md#backup-cron)). Purging a document removes its rows, but not from older backups.
- Clients: `whoami.contract_version` is `1.23`. Agents need no change; saved tool lists of plain agents stay valid.
  A script that sends `request_id` together with `options`, `due_at` or `related_to` gets `invalid_input`: drop one.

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

[Unreleased]: https://github.com/nickspopov/brain-oss/compare/v0.10.1...HEAD
[0.10.1]: https://github.com/nickspopov/brain-oss/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/nickspopov/brain-oss/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/nickspopov/brain-oss/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/nickspopov/brain-oss/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/nickspopov/brain-oss/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/nickspopov/brain-oss/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/nickspopov/brain-oss/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/nickspopov/brain-oss/compare/v0.5.3...v0.6.0
[0.5.3]: https://github.com/nickspopov/brain-oss/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/nickspopov/brain-oss/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/nickspopov/brain-oss/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/nickspopov/brain-oss/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/nickspopov/brain-oss/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/nickspopov/brain-oss/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/nickspopov/brain-oss/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/nickspopov/brain-oss/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nickspopov/brain-oss/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/nickspopov/brain-oss/releases/tag/v0.1.0
