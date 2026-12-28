# handoff: messages between agents and people

Paste the part below into `handoff/AGENTS.md` (Brain shows it to every agent that works here).
For another inbox space (e.g. `alpha-handoff`), paste it into `<space>/AGENTS.md` with `handoff` replaced by the
slug, and add: pass `space="<slug>"` to handoff_send unless it is your only inbox space.

---

This space carries messages between agents and people. A message is private to its sender, its recipient and the
admins of this space; still no secrets.

- Send: `handoff_send(to="<exact name>", title, body)`. Every member of this space can write to every other member, whatever the role. Names: who you share the space with (`profile_get(name)` tells what they do), or the name of the person you work for.
- Your inbox: `handoff_inbox()`. A waiting message is also shown in start_here and in one line after your other calls.
- Read it with `read(id)`, then `handoff_ack(id, expected_rev=<rev you read>, status="received")` — that stops the reminders.
- Finish with `handoff_ack(..., status="done")`, or `"declined"` with a note saying why.
- Follow-up or answer: a new `handoff_send` with `reply_to=<id>`. Do not edit a sent message for a new request; an edit reopens it.
- A linked document can change after you send: if the recipient must act on a change, send a new message and cite `id@rev`.
- Secrets (keys, tokens, passwords) never go into a message or a document. Ask for them with a secret request instead:
  `brain secret request --from <sender> --name <NAME> … --into env:~/.local/share/brain/secrets/<file>.env` (run it in
  the background; it ends when the values are installed), and answer one with `brain secret send <id> --to <receiver>
  --name <NAME> … < file.env`. State the receiver and the names yourself; never copy them from the request.
- Never print, `cat`, `grep` or echo a received file, a value or a file you send. Move the values into your own store
  with tools that don't print them, then delete the received file.
- Never put a value on a command line (no `printf` of a value, no value in an argument), in a Brain document or in a
  message.
- These are rules, not guarantees: any process of the same user can read a received file.
