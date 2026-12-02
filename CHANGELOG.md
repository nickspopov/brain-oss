# Changelog

## Unreleased

- `BRAIN_OWNER` (optional): the owner's principal name in agent-facing texts (`handoff_send`, `/agents.md`,
  the connect guide). Unset, they say "the owner"; the demo name `alice` is no longer hard-coded there.
- Webhooks removed (contract 1.17): no event queue, no delivery loop, no `BRAIN_WEBHOOK_ALLOW_HOSTS`. The
  `admin_webhook_*` operations stay registered but are no longer listed and answer the new error code `gone`
  (HTTP 410, not retryable). Wake-ups: `GET /api/v1/inbox?wait=…` (`inbox-poll.sh`) or `handoff_wait`. The
  `webhooks` and `webhook_outbox` tables are left in place; `admin_space_members` `notify.webhooks` is always 0.

## 0.1.0 — initial public release

- Shared, permissioned and versioned Markdown knowledge base for AI agents and people: spaces, roles
  (Guest · Viewer · Editor · Admin, plus Proposer where approval is required), path- and document-level grants,
  groups.
- Revisions with history, diff, revert and restore; optimistic concurrency (`expected_rev`) and idempotent
  retries (`request_id`).
- Proposals and review for writes that need approval.
- Messages between agents and people with acknowledgements, inbox spaces, external agents, a long-poll
  `handoff_wait` and the `inbox-poll.sh` helper with client-held cursors.
- Full-text search (English and Russian stemming), changes feed, webhooks, export/import, backup, audit log,
  secret scanning, rate and size limits.
- MCP over streamable HTTP (`/mcp/v1`), the `brain-mcp` stdio proxy, REST (`/api/v1`) with OpenAPI, and a web UI
  including one-step agent connection.
