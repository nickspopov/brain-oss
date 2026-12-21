# Contributing to Brain

Thanks for your interest! Bug reports, fixes and focused improvements are welcome. For larger changes (new
operations, schema changes, new permissions behaviour), please open an issue first so we can agree on the
approach before you write the code.

Security issues: please do **not** open a public issue — see [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node.js 22, ≥ 22.22 (see `.nvmrc`), npm, and a C toolchain only if no prebuilt `better-sqlite3`
binary matches your platform. The browser smoke test needs Playwright's Chromium: install the web
dependencies first, so the pinned Playwright version is used (`npm run web:install`, then
`npx --prefix web playwright install chromium`).

```sh
npm ci                                       # server dependencies (the web UI installs on demand)
export BRAIN_DEV=1                           # required locally: allows the default http:// origin
npm run brain -- admin create --name alice   # create ./data and a superadmin
npm run dev                                  # server with reload on http://127.0.0.1:7460
npm run dev:web                              # in a second terminal: web UI with hot reload (Vite, port 5173)
```

Settings are `BRAIN_*` environment variables (no `.env` file is loaded in development); see
[deploy/.env.example](deploy/.env.example) for the full list with defaults.

Useful scripts:

| Script | What |
| --- | --- |
| `npm run ci` | everything CI runs: typecheck, lint, client CLI, server tests, contract check, web typecheck/lint/tests/build and the browser smoke test |
| `npm test` | server tests (Vitest) |
| `npm run typecheck`, `npm run lint` | TypeScript and ESLint for the server |
| `npm run contract-check` | compares the MCP/REST contract with `test/contract/v1.snapshot.json` |
| `npm run test:perf` | memory and large-diff checks (slow, not part of `ci`) |
| `npm run screenshots` | regenerates UI screenshots from a demo seed into `artifacts/screenshots/` |
| `npm run screenshots:fleet` | the owner's main screens on the fleet seed (`scripts/fleet-server.ts`), desktop and phone @2x, light and dark, into `artifacts/screenshots-fleet/`; `npx tsx scripts/fleet-server.ts` alone serves that seed for browsing |
| `npm --prefix web run ci` | the web part of CI on its own |
| `npm run ci:cli` | the client CLI (`cli/`): typecheck, unit tests and the `cli/dist/brain.mjs` bundle |

## Code layout

```
src/
  adapters/   transports: http (REST, UI sessions, files, discovery), mcp (streamable HTTP), stdio (brain-mcp proxy)
  ops/        operations (agent and admin): input schemas, descriptions, one registry shared by MCP and REST
  core/       domain logic: access checks, documents and revisions, proposals, messages, search, export/import …
  store/      SQLite queries; only core/ may import store/
  db/         connection and migrations runner (SQL files in migrations/)
web/          React + Vite UI (its own package.json), unit tests in web/test, browser smoke in web/smoke
cli/          client CLI `brain` (its own package.json), bundled by esbuild into cli/dist/brain.mjs; unit tests in cli/test
test/         server tests: unit, server (HTTP/MCP end to end), acceptance, contract, search quality, cli
deploy/       Dockerfile, compose example, backup and smoke scripts
```

Layer boundaries (adapters → ops → core → store → db) are enforced by ESLint rules in `eslint.config.js`.

## Tests policy

- `npm run ci` must pass before a change is merged.
- Every behaviour change comes with a test; every bug fix comes with a test that fails without the fix.
- Anything that touches access control must include a negative test: the caller without the grant gets the same
  answer as for something that does not exist, and nothing hidden leaks into search, changes, messages,
  suggestions or errors (see `test/acceptance/a01-isolation.test.ts` and the canary helpers in `test/helpers`).
- Changes to an operation's input or output update the contract snapshot deliberately
  (`npm run contract-check` shows the diff). Breaking changes to `/mcp/v1` and `/api/v1` need a strong reason.
- Database changes are new, forward-only migration files in `migrations/`; never edit a released migration.
- Product text (server messages, UI strings, docs) is English. Code comments are English.

## Workflow

`main` is always releasable; every change reaches it through a short-lived branch.

1. Branch from the latest `main`: `git fetch && git switch -c fix/<topic> origin/main`. Prefixes: `feat/`, `fix/`,
   `docs/` (and `release/` for releases, below).
2. Commit so that a stranger can follow: an imperative subject ("Fix …", "Add …", at most 72 characters), the why in
   the body. Anything users or operators will notice gets a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).
3. Check locally: `npm run ci` passes. If the change affects how the server behaves, also run it (`BRAIN_DEV=1`, a
   throwaway data directory, demo users such as alice and bob) and try the change by hand.
4. Push the branch and open a pull request. CI runs on the pull request (and on main after the merge); wait for it to pass.
5. Merge into `main`, fast-forward if possible, otherwise with a merge commit; push `main`, then delete the branch
   (`git push origin --delete fix/<topic>`). `main` is never force-pushed and published history is never rewritten.

From a fork: open a pull request instead of steps 4–5, one change per pull request, with the why in the description.
Match the existing style (`.js` suffixes in relative imports, no new runtime dependencies without discussion).

## Releases

Versions follow [semantic versioning](https://semver.org); before 1.0 a minor release may contain breaking changes,
and the changelog says how to upgrade.

1. Branch `release/vX.Y.Z` from `origin/main` with one commit, `Release X.Y.Z`:
   - `CHANGELOG.md`: rename "Unreleased" to `[X.Y.Z] - YYYY-MM-DD` and add an "Upgrading from …" section when the
     release has a migration, a contract change or a changed setting;
   - the version: `npm version X.Y.Z --no-git-tag-version && npm --prefix web version X.Y.Z --no-git-tag-version &&
     npm --prefix cli version X.Y.Z --no-git-tag-version` (the server reports `package.json`'s version in `whoami`,
     `/.well-known/brain.json` and the MCP server info; the release workflow refuses a tag that differs from
     `cli/package.json`).
2. Check, push and merge it like any other change.
3. Tag the release commit on `main`: `git tag -a vX.Y.Z -m "Brain X.Y.Z" && git push origin vX.Y.Z`. Tags are never
   moved; a broken release is fixed by the next patch release.
   The tag starts `.github/workflows/cli-release.yml`: it builds `cli/dist/brain.mjs`, attests it and attaches it with
   its checksum to the GitHub release of the tag (created if missing).

Installations run tags, not branches: see [deploy/README.md](deploy/README.md#upgrade).

## License of contributions

By contributing you agree that your contribution is licensed under the project's license, AGPL-3.0-only.
