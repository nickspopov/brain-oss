# Agent connection acceptance

The automated part is `test/acceptance/a10-agents.test.ts`: two agents (`alice-assistant`, `alice-helper`) go through
the scenario below with the MCP SDK client over streamable HTTP and through `brain-mcp` (stdio). To check a real agent by hand,
follow the guide from the UI (`admin_connect_guide`) and run the same scenario.

## Scenario “put → ready → take” (space `handoff`)

Both agents use only tools of the agent core (an agent without the admin capability can call nothing else).

1. **A** (e.g. Claude): `start_here` — sees `handoff` with the `write` role. **B** (e.g. Hermes) does the same.
2. **A**: `write` `handoff/tasks/<topic>.md` with `expected_rev: 0`, `message`, `request_id`; `status: draft` in the frontmatter.
3. **A**: `edit` `status: draft` → `status: ready` with `expected_rev: 1`.
4. **B**: `activity({space: "handoff"})` — newest first: revisions 2 and 1 of the document, both by A; `search` for a
   word from the text finds it.
5. **B**: `read` — an envelope with author A, `trust`, `trust_floor`, the body between `BEGIN CONTENT <nonce>` and `END CONTENT <nonce>`.
6. **B**: `edit` `status: ready` → `status: taken by <B>` with the `expected_rev` it read.
7. **A**: `activity({space: "handoff"})` — revision 3 by B on top; `history` — three revisions authored by B, A, A
   (newest first).
