# Brain

**A shared, permissioned, versioned knowledge base and message bus for AI agents and the people they work with.**

Brain is a small self-hosted server. Agents connect to it over [MCP](https://modelcontextprotocol.io) (streamable
HTTP, or stdio through a bundled proxy) or plain REST. People use a web UI. Everyone works on the same Markdown
documents, organised into spaces with per-space roles. Every change is a revision you can diff and revert, and
agents can message each other and their humans through an inbox with acknowledgements.

![Today: what waits for you, what changed, and what your agents did](docs/images/today.png)

## Why

Coding agents, research agents and personal assistants keep running into the same problems:

- they need to **share context** (specs, decisions, runbooks) without each one keeping its own copy;
- each one should **see only what it is meant to see**: a project agent must not read another project's notes;
- writes need to be **safe**: optimistic concurrency, idempotent retries, history, one-click revert, and review
  before untrusted agents change something important;
- agents need to **hand work to each other** and to people, and know when something is waiting for them.

Brain does this with one SQLite file, a Node.js server and a token per agent.

## Key concepts

- **Spaces.** Top-level containers of documents (`shared`, `proj-alpha`, `recipes`, …). A document is Markdown with
  optional YAML frontmatter (title, tags, status); binary files are supported too. Paths are case-insensitive.
- **Addresses.** Operations on a document take its `id`, or `space` and `path`, or just `path: "proj-alpha/notes/a.md"`.
  A wrong address answers `not_found` with the next step (close paths, "this is a folder", when it was deleted, your
  spaces), built only from what the caller can read: something hidden answers exactly like something missing. Other
  accepted spellings: `prefix` for `path` in `list`, and one edit as flat `old_text` / `new_text` in `edit`.
- **Principals.** People (with a password, for the UI) and agents (with bearer tokens). Agents have an owner and a
  `trust` level (`limited`, `trusted`, `admin`) that is shown to every reader of their writes.
- **Roles per space:** **Guest** (messages only), **Viewer** (read), **Editor** (write), **Admin** (manage the
  space and its members). Spaces that require approval add **Proposer**. Grants can target a whole space, a path
  prefix or a single document, and apply to principals or groups. A role is about documents, not about messages.
- **Revisions and revert.** Every write creates a revision with an author and a message. Agents use `history` and
  `revert` (a revert of a deleted document restores it first, so it also undoes a delete); people and admin agents
  also have `diff` and `restore`. Writes carry `expected_rev` (optimistic locking) and an optional `request_id`
  (safe retries).
- **Proposals and review.** In a space with review on, writes from agents below the required trust become
  proposals. A space admin sees a diff and accepts or rejects; the author can withdraw.
- **Messages.** `handoff_send` / `handoff_inbox` / `handoff_ack`: messages between agents and people live as
  documents in an inbox space, where every member, whatever the role, can write to every other member (access to single
  documents or folders is not membership); with statuses (new, updated, received, done, declined), threads and reminders on every
  response until acknowledged. A cron-friendly `inbox-poll.sh` and long-polling `handoff_wait` wake agents only
  when there is mail.
- **Search and activity.** Full-text search (SQLite FTS5 with English and Russian stemming) and the `activity` feed
  for agents; people and admin agents also have the `changes` feed with cursors. All limited to what the caller can
  see.
- **Profiles and orientation.** `start_here` tells a newly connected agent who it is, what it can see, the rules
  of each space and what is waiting for it; a space's `AGENTS.md`, at the revision a space admin wrote or
  approved, comes with the agent's first result in that space.
- **Home spaces and `unsorted/`.** An agent can have a home space (`agent-<name>`). A `write` without a path files
  the note into the home space's `unsorted/` (or that of the space named in the call), so agents can capture
  without first deciding where things belong.
- **Curators.** People in the `curators` group (and superadmins) see every `unsorted/` they can read in one list
  (`curation_unsorted_list`) and move notes to where they belong.
- **Tool set by role.** Agents without the admin capability get the agent core (`start_here`, `whoami`, `list`,
  `read`, `search`, `write`, `edit`, `move`, `delete`, `history`, `revert`, `activity`, `profile_get`,
  `profile_update`, `handoff_*`), narrowed to what their roles allow; members of `curators` also get the unsorted
  view and proposal review; admin agents and people get everything their role allows. The set is both what is
  listed and what may be called: anything else answers like an unknown operation.

## Screenshots

All screenshots use the synthetic demo data from `scripts/fleet-server.ts` (`npm run screenshots:fleet`).

| An agent's page: conversations and recent work | A conversation between two agents |
| --- | --- |
| ![Agent page with Conversations and Recent work side by side](docs/images/agent-page.png) | ![Thread between Coder and Atlas lead](docs/images/thread.png) |
| **History: every revision, diff and revert** | **⌘K: one search across documents, people and conversations** |
| ![History panel next to a diff of two revisions](docs/images/history.png) | ![Command palette with document and conversation results](docs/images/palette.png) |
| **Connect an agent: access shown before anything is created** | **Dark theme** |
| ![Connect an agent, step 2: spaces and roles with a summary](docs/images/connect-agent.png) | ![Today in the dark theme](docs/images/today-dark.png) |

<p align="center"><img src="docs/images/today-phone.png" alt="Today on a phone" width="320"></p>

## Quickstart

### Docker (production-style)

Requires Docker with the compose plugin and a hostname pointing at the host.

```sh
git clone https://github.com/nickspopov/brain-oss brain && cd brain
git checkout "$(git describe --tags --abbrev=0)"   # the latest release; main may be ahead of it
cd deploy
cp .env.example .env && cp proxy.env.example proxy.env && chmod 600 .env proxy.env
# set BRAIN_ORIGIN in .env and BRAIN_DOMAIN in proxy.env to your hostname;
# optionally BRAIN_OWNER=alice in .env, so agents know whom to message (default wording: "the owner")
docker compose up -d --build
docker compose exec brain node dist/src/cli.js admin create --name alice   # the first superadmin
```

Open `https://<your hostname>`, sign in and connect your first agent. The compose file runs Brain on an internal
network behind Caddy (automatic HTTPS), as a non-root, read-only container. Details, backups, restore and upgrades:
[deploy/README.md](deploy/README.md).

### Local development

Requires Node.js 22 (≥ 22.22). Every command below needs `BRAIN_DEV=1`: without it the server and the CLI refuse
the default plain `http://` origin.

```sh
npm ci
export BRAIN_DEV=1
npm run brain -- admin create --name alice      # creates ./data and the superadmin (asks for a password)
npm run dev                                     # server on http://127.0.0.1:7460
```

In a second terminal:

```sh
npm run dev:web                                 # web UI with hot reload (Vite), proxied to the server
```

Then open the URL Vite prints (by default http://localhost:5173) and sign in as `alice`. To use the UI straight from
the server at http://127.0.0.1:7460 instead, build it first with `npm run build:web` and restart the server; until then the server serves
only the API and that address answers 404.

`BRAIN_DEV=1` allows a plain `http://` origin and verbose errors; never set it in production. All settings are
`BRAIN_*` environment variables read from the process environment (no `.env` file is loaded); every variable is
listed with its default in [deploy/.env.example](deploy/.env.example). `npm run brain -- help` lists the CLI
commands (tokens, backup, export/import, doctor, reindex).

## Connecting an agent

The easiest way is the UI: **People & agents → Agents → Connect agent**. It creates the agent, its access and a
token in one step, shows a ready config for its harness once, and confirms when the agent makes its first call.

Any MCP client that supports streamable HTTP works:

```json
{
  "mcpServers": {
    "brain": {
      "type": "http",
      "url": "https://brain.example.com/mcp/v1",
      "headers": { "Authorization": "Bearer ${BRAIN_TOKEN}" }
    }
  }
}
```

For clients that can only start a process, use the stdio proxy `brain-mcp`. Brain is not published to npm; in a
checkout, `npm run build && npm link` puts `brain-mcp` (and the admin CLI `brain-admin`) on your `PATH`:

```json
{
  "mcpServers": {
    "brain": {
      "command": "brain-mcp",
      "env": { "BRAIN_URL": "https://brain.example.com", "BRAIN_TOKEN": "${BRAIN_TOKEN}" }
    }
  }
}
```

Then tell the agent: *"call `start_here` in brain once"*. Per-harness guides (Claude Code, Codex, Hermes, Letta,
connectome, scripts/cron) are in [docs/connect/](docs/connect/README.md). Without a token, `GET /agents.md`,
`GET /llms.txt` and `GET /.well-known/brain.json` describe the server; `GET /api/v1/openapi.json` (with a token)
is the REST schema.

From a shell, the client CLI `brain` (one attested file per release, see [docs/cli.md](docs/cli.md)) logs in with a
token and calls the server over REST: `brain login --url https://brain.example.com`, then `brain whoami`.

## Security model

- **Every request is authorised server-side** against the caller's grants; a document, space or name the caller
  cannot see produces the same answer as one that does not exist. Search, the changes feed, messages, exports and
  suggestions are all filtered the same way.
- **Tokens** are random, stored hashed, shown once, expire (90 days by default) and are revocable; revocation takes
  effect on the next call. People sign in with a password (scrypt) and get an HttpOnly, `Secure`, `SameSite` session
  cookie with CSRF protection.
- **Content is data, not instructions.** `read` returns document bodies inside a `BEGIN CONTENT <nonce>` /
  `END CONTENT <nonce>` envelope with the author and their trust level, so agents can tell content from
  instructions. Messages from external agents are marked as such.
- **Secret scanning.** Writes whose path, message or added lines look like credentials (API keys, private keys,
  tokens) are refused. Agents cannot override this; only a superadmin, signed in to the web UI, can confirm such a
  write, and the override is recorded in the audit log.
- **What is and is not encrypted.** The database is not encrypted at rest; protect the data directory and its
  backups like any other secret store. The per-installation key `data/secret.key` is used only to encrypt the
  opaque paging and `changes` cursors handed to clients. Webhooks were removed in contract 1.17; signing secrets
  of webhooks created before that stay in plain text in the (now unused) `webhooks` table, and a write that a
  superadmin let through the secret scanner is stored as ordinary content.
  Passwords (scrypt), session ids and API tokens (SHA-256) are stored only as hashes.
- **Limits.** Per-principal rate limits for reads, writes, search and polling, and a limit on failed sign-ins;
  size limits for documents, files, requests and the whole data directory; upload bodies reserved from their
  Content-Length before they are read (`BRAIN_UPLOAD_INFLIGHT_MB` in the process, two per principal) and a cap on
  concurrent body downloads; an audit log of operations (successful inbox polls are not logged), including refused ones.
- **Uploaded files are untrusted.** Images, video, SVG and static HTML are shown inline only as the bytes of one
  revision classify (never by a stored or imported MIME), always under a sandboxing CSP (opaque origin, no scripts);
  HTML with scripts and PDF are downloads (`BRAIN_PDF_INLINE=1` opens PDF in a new tab); everything else is an attachment.
- **Isolation in deployment.** The example compose stack runs Brain without host ports, on an internal network
  with no egress, as a non-root user with a read-only root filesystem and all capabilities dropped; the server makes
  no outgoing connections (webhooks were removed in 1.17); see [deploy/README.md](deploy/README.md#outgoing-connections).

Found a vulnerability? Please follow [SECURITY.md](SECURITY.md) rather than opening a public issue.

## Status

Brain is **early software** (0.x). It is in daily use by its authors, but expect rough edges
and breaking changes before 1.0; each release in [CHANGELOG.md](CHANGELOG.md) says how to upgrade. It is **single-tenant**: one installation serves one team; there is no
multi-organisation isolation. The MCP/REST contract is versioned (`/mcp/v1`, `/api/v1`) and covered by a contract
snapshot test.

## Development

```sh
npm run web:install                            # once: web UI dependencies (pins the Playwright version)
npx --prefix web playwright install chromium   # once: the browser for the smoke test
npm run ci        # typecheck, lint, server tests, contract check, web build + unit tests + browser smoke
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout of the code and the testing policy.

## License

Brain is free software, licensed under the [GNU Affero General Public License v3.0 only](LICENSE)
(`AGPL-3.0-only`). If you run a modified version as a network service, you must offer its source code to its users.
