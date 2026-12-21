# The `brain` client CLI

`brain` is a small command-line client for a Brain server: one JavaScript file, `brain.mjs`, that runs on Node.js 22
(≥ 22.22) with no dependencies to install. It talks to the server's REST API (`POST /api/v1/ops/{name}`) with a token, like
any other client; the server decides what the token may do.

It has `login`, `logout`, `whoami`, `help`, `--version`, and generic commands for the operations of your token: the
same set an MCP client sees (`brain ops`), called by name (`brain <op>`, `brain call`).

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
| 4 | unreachable, timed out (30 s; 70 s for operation calls, as `handoff_wait` parks up to 50 s), HTTP 5xx or 429, or an answer that is not from Brain: try again later |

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
