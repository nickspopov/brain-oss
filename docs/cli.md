# The `brain` client CLI

`brain` is a small command-line client for a Brain server: one JavaScript file, `brain.mjs`, that runs on Node.js 22
(≥ 22.22) with nothing else to install (its one library, `@hpke/core`, is bundled). It talks to the server's REST API (`POST /api/v1/ops/{name}`) with a token, like
any other client; the server decides what the token may do.

It has `login`, `logout`, `whoami`, `help`, `--version`, generic commands for the operations of your token (the
same set an MCP client sees: `brain ops`, called by name with `brain <op>` or `brain call`) and
[secret channels](#secret-channels-brain-secret) (`brain secret …`).

The admin CLI that runs on the server host (create the superadmin, issue tokens, backups) is a different program:
`brain-admin` (`node dist/src/cli.js` in the container).

## Install

Every release on GitHub carries `brain.mjs`, its SHA-256 checksum and a GitHub artifact attestation (build provenance:
which workflow, commit and tag built the file). Download and verify before the first run:

```sh
gh release download -R nickspopov/brain-oss -p 'brain.mjs*'   # the latest release; or name a tag: v0.6.0
sha256sum -c brain.mjs.sha256                                  # macOS: shasum -a 256 -c brain.mjs.sha256
gh attestation verify brain.mjs -R nickspopov/brain-oss
install -m 755 brain.mjs ~/.local/bin/brain                            # any directory on your PATH
brain --version
```

`gh attestation verify` checks that the file was built by this repository's release workflow; a file that fails it did not
come from there. Brain itself does not serve the CLI.

## Log in

```sh
brain login --url https://brain.example.com                        # asks for the token (hidden)
printf '%s\n' "$BRAIN_TOKEN" | brain login --url https://brain.example.com   # or from stdin
```

- `--url` is the server **origin** only: scheme, host and port. A path, a query, a fragment or `user:password@` is
  refused. `https://` is required, except for `127.0.0.1`, `::1` and `localhost`.
- The token is read from stdin when stdin is not a terminal (one line), otherwise from a prompt that does not echo. It is
  never taken from the command line, where other users and shell history can see it.
- `login` checks the token with `whoami` before saving anything; a wrong token saves nothing.
- **Extra headers** (for example a Cloudflare Access service token): name each with `--header`; their values are read
  after the token, in the same order, one per line or one hidden prompt each:

  ```sh
  brain login --url https://brain.example.com --header CF-Access-Client-Id --header CF-Access-Client-Secret
  ```

## Profiles

A profile is an origin, a token and the names of the extra headers (their values are stored with the token). The default
profile is `default`; use `--profile <name>` for more servers or identities:

```sh
brain login --profile work --url https://brain.work.example
brain whoami --profile work
brain logout --profile work      # forgets the profile here; revoke the token on the server to end it
```

Where the token is kept:

- **Linux with `secret-tool`** (libsecret) and a session bus: in the OS keystore. The token goes to `secret-tool` on
  stdin, never on its command line. The credentials file then holds only the origin and the header names. When the
  keystore refuses (no keyring daemon, as on many headless machines), `login` saves to the file and says so.
  The keystore item is keyed by the credentials file, the server's origin and the profile name, and it stores that
  origin and name next to the token: an item saved for another server or profile is never used (exit 3, "run brain
  login again"), and nothing is sent. Items saved by brain 0.6.0 lack the origin, so keyring users log in once again
  after upgrading; the old item stays in the keyring until removed (`secret-tool clear service brain-cli profile <name>`).
- **Otherwise** (including macOS for now): `$XDG_CONFIG_HOME/brain/credentials`, by default
  `~/.config/brain/credentials`. The directory is created `0700` and the file `0600` from the start, and the file is
  replaced atomically. `brain` refuses to use the file or the directory when it is a symlink, belongs to another user
  or is accessible by group or others. On macOS the Keychain is not used, because `security add-generic-password -w`
  would put the token on a command line.

## Environment

`BRAIN_TOKEN` overrides every profile, the same way as for `brain-mcp`:

| Variable | Meaning |
| --- | --- |
| `BRAIN_TOKEN` | the token; when set, profiles are not read |
| `BRAIN_URL` | the server origin (default `http://127.0.0.1:7460`); the same rules as `--url` |
| `BRAIN_HEADERS` | extra headers as a JSON object, e.g. `{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}` |

`BRAIN_URL` or `BRAIN_HEADERS` without `BRAIN_TOKEN` is an error, so headers meant for one server never go to a profile's
server. Errors about these variables name the variable or the header, never a value.

## Operations

The operations come from the server, per token: `brain` reads your OpenAPI document (`/api/v1/openapi.json`) and calls
`POST /api/v1/ops/{name}`. Built-in commands (`login`, `logout`, `whoami`, `help`, `ops`, `call`, and `secret`, `file`)
always win over an operation of the same name.

```sh
brain ops                                   # what MCP tools/list shows for this token
brain ops --all                             # plus REST-only operations, labelled [rest]
brain read --id 01J…                        # the text an MCP client would get
brain write --space notes --path todo.md --content "$(cat todo.md)" --expected_rev 0 --message 'start'
brain search --query 'deploy' --json        # the REST envelope instead of the text
brain call handoff_send --input msg.json    # the input as a JSON object from a file, or - for stdin
brain read --help                           # description and flags of one operation
```

- **`brain ops [--all] [--json]`** lists exactly what MCP `tools/list` lists for the same token (the operations whose
  `x-brain-adapters` include `mcp`); `--all` adds the REST-only ones, labelled `[rest]`. `[not callable here]` marks the
  ones refused below. `--json` prints `name`, `summary`, `adapters`, `rest_only` and `callable` per operation.
- **`brain <op> [flags]`**: one flag per top-level input field, named exactly like the field (`--expected_rev`):
  `--<field> <value>` for strings and numbers, `--<field>` / `--no-<field>` for booleans, and `--<field>-json <JSON>`
  for any field (objects, arrays, `null`, unions; it is the only form for those and for fields named `json`, `profile`,
  `help` or `input`). Flags and values are not otherwise interpreted.
- **`brain call <op> --input <file.json|->`**: the whole input as one JSON object.
- An operation outside your token's set answers `not_found`, as over MCP; nothing is sent.

**Output.** By default `brain` asks for the server-rendered text (`X-Brain-Render: text`): the same text blocks MCP
`tools/call` returns for that call, with notes, orientation and inbox lines and the `BEGIN … <nonce>` envelopes around
stored data, printed with a blank line between blocks. Control characters except newline and tab are removed, as for
everything `brain` prints. `--json` prints the REST envelope (`{"ok": true, "result": …}`) instead. Errors print
`<code>: <message>` with exit 1.

**Not callable generically** (exit 2 with a fixed message; nothing that carries input is sent):

- operations whose answer is a credential: those marked `x-brain-credential` in OpenAPI, plus `admin_token_issue`,
  `admin_agent_connect`, `admin_webhook_create` and `admin_webhook_update` in any case. Use the web UI;
- any input that sets a field marked `x-brain-sensitive` (today `password` of `admin_principal_create` and
  `admin_principal_update`), from a flag or from `--input`: a key with that name at any depth and in any letter case
  is refused. Passwords are set in the web UI, never on a command line or in a file;
- every `secret_*` operation: use `brain secret`, which does the encryption. These are refused before anything is sent.

The file routes (raw documents, uploads, exports) are not generic operations: their paths are never taken from discovery.

### Render mode (`X-Brain-Render: text`)

For other clients: `POST /api/v1/ops/{name}` with the header `X-Brain-Render: text` answers
`{"ok": true, "content": [{"type": "text", "text": "…"}, …]}`, the `content` of the MCP `tools/call` result for the same
call (built by the same code), with `Cache-Control: no-store`. Errors keep the error envelope. Any other value of the
header is `invalid_input`. The `secret_*` operations ignore the header and answer the plain envelope. Orientation notes
are shown once per token, as over MCP; render calls and MCP calls with the same token share that state.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | ok |
| 1 | the operation answered with an error (the message is printed) |
| 2 | usage: wrong arguments, a refused URL, bad input on stdin, an unsafe credentials file, an operation or input refused above |
| 3 | not authenticated (wrong, revoked or expired token; no profile), or the server answered with a redirect |
| 4 | unreachable, timed out (30 s; 70 s for operation calls, as `handoff_wait` parks up to 50 s), HTTP 5xx or 429, or an answer that is not from Brain: try again later (after a 429 the message says how many seconds to wait) |

## Secret channels: `brain secret`

A one-shot way to hand over secrets (API keys, tokens) between two principals that can mail each other, without the
values ever passing through Brain in readable form, a chat, a document or a command line.

1. The **receiver** asks one sender for named secrets and says where they go:

   ```sh
   install -d -m 700 ~/.local/share/brain/secrets
   brain secret request --from alice --name STRIPE_KEY --name STRIPE_WEBHOOK_SECRET \
     --into env:~/.local/share/brain/secrets/stripe.env
   ```

   It checks the destination first, makes a one-time key pair in memory (the private key can't be exported) and opens
   the request. On **stderr** it prints the request id, the expiry and the page URL for the sender; then it waits.
2. The **sender** opens the page (`/secrets/<id>`), or answers from the CLI. It states the receiver and the names on its
   own; the CLI compares them with the request **before reading any value**:

   ```sh
   brain secret send <id> --to my-agent --name STRIPE_KEY --name STRIPE_WEBHOOK_SECRET < stripe.env
   ```

   Values come from stdin (a file of `NAME='value'` lines) or, on a terminal, from one hidden prompt per name; never from
   the command line or environment variables.
   Single-line values only in v1; multi-line (PEM, JSON keys) planned for v2 via --value-file and a textarea, files: sink only. They are sealed on the sender's machine (HPKE, RFC 9180: X25519,
   HKDF-SHA256, AES-256-GCM) for the receiver's one-time key; Brain holds only the ciphertext, in memory, until the
   receiver confirms or the request expires.
3. The receiver decrypts, checks that exactly the requested names arrived, installs them and confirms. On **stdout** it
   prints one line and exits 0:

   ```
   STRIPE_KEY, STRIPE_WEBHOOK_SECRET → /home/me/.local/share/brain/secrets/stripe.env (new, 0600) from alice
   ```

### Commands

| Command | What |
| --- | --- |
| `brain secret request --from <principal> --name <NAME> … --into env:<file>\|files:<dir> [--ttl 10m]` | ask for secrets and wait until they are installed; `--ttl` 1m–1h (`90s`, `10m`, `1h`), default 10m |
| `brain secret send <id> --to <receiver> --name <NAME> … [< file.env]` | answer a request you were asked for |
| `brain secret pending` | your open requests, as receiver or sender |
| `brain secret status <id>` | one request: receiver, sender, names, state, expiry |
| `brain secret cancel <id>` | receiver: close your request (only the token that opened it can) |
| `brain secret decline <id>` | sender: refuse a request before sending |

All take `--profile <name>` and the `BRAIN_*` variables like the other commands; `brain secret help` and
`brain secret <command> --help` print the usage. Names: `^[A-Z_][A-Z0-9_]{0,63}$`, at
most 32, no reserved environment names (`PATH`, `LD_*`, `NODE_OPTIONS`, …) and nothing that looks like a key; they are
checked before anything is sent. Names are metadata: both sides and the audit see them. Values: 1 byte to 16 KiB each,
64 KiB sealed together.

**The env file format** (the input of `send` and the `env:` sink): one `NAME='value'` per line, LF line ends, nothing
else: no blank lines, comments, `export`, spaces around `=` or double quotes. A value can't contain `'`, a line break,
NUL or any other control character, and must be valid UTF-8. Duplicate names, names that were not requested and
missing names are refused. Errors cite line numbers only, never a value. Such a file is not meant to be `source`d.

### Sinks

The receiver's `--into` is required; a suggested place is `~/.local/share/brain/secrets/` (create it `0700`).

- `env:<file>`: one file, created `0600` next to its destination, written, fsynced and published with `link(2)`, which
  never replaces an existing file. The written file must read back exactly through the strict parser. Values that the
  format can't hold are refused (ask for them with `files:` instead).
- `files:<dir>`: one directory, staged as a hidden sibling (`0700`, a `0600` file per name), published with one
  `rename(2)`. It accepts any value it receives, but senders can't produce a line break yet: Single-line values only in v1; multi-line (PEM, JSON keys) planned for v2 via --value-file and a textarea, files: sink only.

For both, before the request is opened, again when the secrets arrive (before the lock or any staged file is created)
and a last time right before the publish: every path component is checked with `lstat` and no symlinks are allowed;
each ancestor must belong to root or you and not be writable by group or others (so `/tmp` is refused); the parent must
be yours and must exist; the destination must not be inside a git work tree (a `.git` in any parent) or under a synced
folder (Dropbox, OneDrive, Google Drive, iCloud Drive, `~/Library/CloudStorage`); and it must not exist (create-only:
there is no merge and no overwrite). So a parent that became a symlink, a git work tree or group-writable during the
wait receives nothing, not even a staged copy. A lock file (`.<name>.brain-lock`, `0600`) in the parent keeps two
installs apart.

The checked parent is held open while installing, and before and after each file it creates (lock, stage, a file of
the staged directory) the CLI verifies that the path still leads to that same directory (device and inode) and that it
is still yours and not group- or world-writable; values are written only into a file that passed that check. Node has
no `openat(2)`, so files are still created by path: a same-user process that swaps the parent in the instant between a
check and the create it guards can still get an empty lock or stage file created in the new place (the CLI then
refuses and names it), and one that swaps it between the last check and the publish can redirect the publish itself.
`rename(2)` also replaces an **empty** directory that appears at a `files:` destination after the last check; that loses
nothing.

If anything fails before the publish, nothing is installed and the receiver tells the server `sink_failed` (exit 5); if
a stage or the lock could not be removed, the message names it. A failure after the publish (removing the stage name
of an `env:` file, which is a second link to the installed file, or the lock) does not undo the install: the result
line is printed, a warning on stderr names what is left to remove by hand, the server is told `installed`, and the
exit code is 0 (7 if the confirmation does not get through). No message suggests running the same request again: if
values are missing, the sender answers a new request.

### Timing and retries

The receiver waits in 50-second calls. Its deadline is its own clock: the start of the request plus `--ttl`. After it, it
decrypts nothing (it tells the server `expired_locally`) and exits 9. Network failures and busy answers are retried until
the deadline (`send`, `pending`, `status`, `cancel`, `decline`: for 30–60 seconds), then the command exits 8. A `send`
retry repeats the very same sealed payload, which the server accepts again. The confirmation after an install is retried
until the deadline (at least 15 seconds); if it never gets through, the files stay and the exit code is 7.

### Exit codes

`brain secret` has its own exit codes; `4` does **not** mean "unreachable" here.

| Code | `request` | `send` | `pending`, `status`, `cancel`, `decline` |
| --- | --- | --- | --- |
| 0 | installed and confirmed (also when a leftover stage or lock is named on stderr) | sent | done |
| 1 | the server refused (too many open requests, …) | already answered; a different payload was already sent; other refusals | the server refused; `decline` after sending |
| 2 | usage: arguments, names, `--ttl`, `--into` syntax, unknown sender, refused flags | usage; a stdin that is not the strict format; a value the format refuses | usage; `cancel` as the sender or `decline` as the receiver |
| 3 | not authenticated, or a redirect | same | same |
| 4 | the receiver cancelled or the sender declined | — | — |
| 5 | the destination failed its checks (before the request, on arrival or at publish), or could not be written; nothing was installed | — | — |
| 6 | decryption failed, or not exactly the requested names arrived | not the sender; receiver ≠ `--to`; names ≠ `--name`; names in stdin ≠ `--name` | — |
| 7 | installed, but the server never confirmed | — | — |
| 8 | channel lost (gone, superseded by another wait, Brain restarted) or the server stayed unreachable | no such request for you, or unreachable | same |
| 9 | the local deadline passed; nothing was decrypted | — | — |

### What is protected, and what is not

- **Protected:** values never pass through Brain, a proxy or Cloudflare readable: only the ciphertext, held in memory
  and dropped at confirmation or expiry (not in the database, logs or backups). The sender's CLI reads no value before
  receiver and names match. Values are never printed, put on a command line or taken from environment variables; errors
  are fixed texts without values or names. `brain secret` turns off Node's diagnostic reports and refuses to run with
  the inspector or heap, CPU or report flags (in its arguments or `NODE_OPTIONS`).
- **Not protected:** names, sizes, timing and who exchanged with whom (the audit has them). Anyone running as the
  receiving user can read the received file: move the values into your own store and delete the file. Core dumps are
  the operator's job (`ulimit -c 0`); JavaScript strings can't be wiped from memory. A sender who types the wrong
  receiver or names that match the request still sends. Clipboard history and terminal scrollback are outside `brain`.
- **Rules for agents** (also in [connect/handoff-AGENTS.md](connect/handoff-AGENTS.md)): never print, `cat`, `grep` or
  echo a received file, a value or a sent file; move values into your store with tools that don't print them, then
  delete the file; never put a value on a command line, in a Brain document or in a message.

## Security notes

- **Origin binding.** The token and the extra headers are sent only to the profile's origin, on every request with the
  header `X-Brain-Client: cli/<version>`. The server audits these calls with route `cli`.
- **No redirects.** `brain` never follows a redirect. Any 3xx answer ends the command with exit 3 and the message "The
  server answered with a redirect (HTTP 3xx): a Cloudflare Access login or a wrong URL. Nothing was sent to the redirect
  target." The target is not printed. (Node's `fetch` would otherwise forward headers such as `CF-Access-Client-Secret`
  to another origin.) When you see it, check the URL and the access-proxy headers of the profile.
- **Printed text.** Everything `brain` prints has control characters (except newline and tab) and bidirectional
  overrides removed, so a server answer cannot drive your terminal. Tokens and header values are never printed; error
  messages are fixed texts.
- `brain logout` removes the token from this machine only. To end a token, revoke it on the server.
