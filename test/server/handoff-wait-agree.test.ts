// handoff_wait and handoff_inbox tell one story: for every inbox x outbox state the wait text names mail only when the
// inbox holds it, always says which call comes next, and an answer it has reported once does not end the next wait.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../../src/core/tokens.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
let me: Client;
let peer: Client;

beforeEach(async () => {
  h = await startHarness({ env: { BRAIN_INBOX_WAIT_MAX_S: '1' } });
  w = buildWorld(h);
  me = w.client('alphabot', 'mcp');
  peer = w.client('alice-helper');
});
afterEach(async () => {
  await h.close();
});

interface Msg {
  id: string;
  rev: number;
  status: string;
}
interface Wait {
  status: string;
  until: string;
  next_call: string | null;
  waiting: number;
  answered: number;
  open?: number;
}
const send = async (from: Client, to: string, title: string): Promise<Msg> => (await from.call<{ message: Msg }>('handoff_send', { to, title, body: 'Body.' })).message;
const ack = (who: Client, m: Msg, status: string) => who.call('handoff_ack', { id: m.id, expected_rev: m.rev, status });
async function wait(input: Record<string, unknown> = { minutes: 30 }): Promise<Wait & { text: string }> {
  const r = await me.raw<Wait>('handoff_wait', input);
  if (!r.body.ok) throw new Error(r.text);
  return { ...r.body.result, text: (JSON.parse(r.text) as { rendered: string }).rendered };
}
const inbox = async (): Promise<Msg[]> => (await me.call<{ messages: Msg[] }>('handoff_inbox')).messages;
const answerOne = async (title = 'Question'): Promise<void> => ack(peer, await send(me, 'alice-helper', title), 'done') as Promise<never>;

const OUTBOX_CALL = 'handoff_inbox(box="out")';
const INBOX = ['empty', 'unread', 'received-but-open'] as const;
const OUTBOX = ['none', 'unseen answer', 'answer reported by a wait', 'seen answer'] as const;

describe.each(INBOX)('inbox %s', (inState) => {
  it.each(OUTBOX)('outbox: %s', async (outState) => {
    if (outState !== 'none') await answerOne();
    if (outState === 'answer reported by a wait') expect((await wait()).status).toBe('answered');
    if (outState === 'seen answer') await me.call('handoff_inbox', { box: 'out' });
    const m = inState === 'empty' ? undefined : await send(peer, 'alphabot', 'Task');
    if (m && inState === 'received-but-open') await ack(me, m, 'received');
    const unseen = outState === 'unseen answer' || outState === 'answer reported by a wait' ? 1 : 0;

    const first = await wait();
    const listed = await inbox();
    const unread = listed.filter((x) => x.status === 'new' || x.status === 'updated');
    expect(first).toMatchObject({ waiting: unread.length, open: listed.length - unread.length, answered: unseen });
    expect(first.status).toBe(inState === 'unread' ? 'mail' : outState === 'unseen answer' ? 'answered' : 'no_mail');
    const agree = (r: Wait & { text: string }) => {
      // Mail is announced exactly when the inbox holds unread mail, with the calls that handle it.
      expect(r.text.includes('read("')).toBe(unread.length > 0);
      if (m && inState === 'unread') expect(r.text).toContain(`read("${m.id}"), then handoff_ack(id="${m.id}", expected_rev=1, status="received")`);
      expect(r.text.includes('handoff_inbox lists')).toBe(inState === 'received-but-open');
      if (r.status !== 'unhandled') expect(r.text.includes(OUTBOX_CALL)).toBe(unseen > 0);
      expect(/^No mail\./.test(r.text)).toBe(listed.length === 0 && unseen === 0);
      expect(r.next_call).not.toBeNull();
      expect(r.text).toContain(r.next_call!);
    };
    agree(first);

    // Again without acting: an answer never ends a second wait, unread mail does and is refused the third time.
    const second = await wait({ until: first.until });
    expect(second.status).toBe(inState === 'unread' ? 'mail' : 'no_mail');
    agree(second);
    const third = await wait({ until: first.until });
    expect(third.status).toBe(inState === 'unread' ? 'unhandled' : 'no_mail');
    agree(third);
    if (inState === 'unread') expect(third.next_call).toBe(`read("${m!.id}")`);

    // Following the text ends every reminder.
    if (m && inState === 'unread') await ack(me, m, 'done');
    if (unseen) expect((await me.call<{ messages: Msg[] }>('handoff_inbox', { box: 'out' })).messages).toHaveLength(1);
    const after = await wait({ until: first.until });
    expect(after.status).toBe('no_mail');
    expect(after.text.includes(OUTBOX_CALL)).toBe(false);
  }, 20_000);
});

describe('handoff_wait: answers', () => {
  it('a new answer after a reported one ends the wait again; an answer first named next to new mail is reported too', async () => {
    await answerOne('One');
    expect((await wait()).status).toBe('answered');
    expect((await wait()).status).toBe('no_mail');
    await answerOne('Two');
    const two = await wait();
    expect(two.text).toMatch(/^Answered: "Two" done by alice-helper/);
    expect(two.text).toContain('2 answers in all');
    await answerOne('Three');
    const m = await send(peer, 'alphabot', 'Task');
    expect((await wait()).text).toContain(`3 answered, not looked at yet: ${OUTBOX_CALL}`);
    await ack(me, m, 'done');
    expect((await wait()).status).toBe('no_mail');
    // The answers are still listed until the agent looks.
    expect((await me.call<{ messages: Msg[] }>('handoff_inbox', { box: 'out' })).messages).toHaveLength(3);
  }, 20_000);

  it('a wait for the inbox alone, or by another token, leaves an answer to the wait that asks for it', async () => {
    await answerOne();
    const m = await send(peer, 'alphabot', 'Task');
    expect((await wait({ minutes: 5, events: 'inbox' })).status).toBe('mail');
    expect((await wait({ minutes: 5, events: 'answers' })).status).toBe('answered');
    await ack(me, m, 'done');
    expect((await wait()).status).toBe('no_mail');
    me = makeClient('mcp', h, issueToken(h.core, w.principals.alphabot.id, { label: 'second', createdBy: w.principals.alice.id }).token);
    expect((await wait()).status).toBe('answered');
  }, 20_000);

  it('an unseen answer is on the outbox page that marks it seen, also behind 50 open messages', async () => {
    const asked = await send(me, 'alice-helper', 'Question');
    for (let i = 0; i < 50; i++) await send(me, 'alice-helper', `Open ${i}`);
    await ack(peer, asked, 'done');
    expect((await me.call<{ messages: Msg[] }>('handoff_inbox', { box: 'out' })).messages[0]).toMatchObject({ id: asked.id, status: 'done' });
  }, 60_000);

  it('more unseen answers than a page: every one is shown once, and a reopened message is not an answer', async () => {
    const asked: Msg[] = [];
    for (let i = 0; i < 52; i++) asked.push(await send(me, 'alice-helper', `Q${i}`));
    for (const m of asked) {
      h.clock.advance(1000);
      await ack(peer, m, 'done');
    }
    // The first one is asked again: open, although it has been resolved once.
    await me.call('edit', { id: asked[0]!.id, edits: [{ old_text: 'Body.', new_text: 'Body, once more.' }], message: 'again' });
    const look = async () => (await me.call<{ messages: Msg[] }>('handoff_inbox', { box: 'out' })).messages;
    // One space: the newest answers first, however often it is asked, and nothing is marked seen.
    for (let i = 0; i < 2; i++) {
      const scoped = (await me.call<{ messages: Msg[] }>('handoff_inbox', { box: 'out', space: 'handoff' })).messages;
      expect(scoped.map((m) => m.id)).toEqual(asked.slice(2).reverse().map((m) => m.id));
    }
    const first = await look();
    expect(first.map((m) => m.id)).toEqual(asked.slice(1, 51).map((m) => m.id));
    expect((await look()).map((m) => [m.id, m.status])).toEqual([[asked[51]!.id, 'done'], [asked[0]!.id, 'updated']]);
    expect((await look()).map((m) => m.id)).toEqual([asked[0]!.id]);
  }, 120_000);

  it('a page of events reports only the answers on it', async () => {
    const start = (await wait({ until: '2000-01-01T00:00:00Z' })) as unknown as { next_cursor: string };
    const asked = await send(me, 'alice-helper', 'Question');
    for (let i = 0; i < 100; i++) await send(peer, 'alphabot', `Task ${i}`);
    await ack(peer, asked, 'done');
    const page = (await wait({ minutes: 5, since: start.next_cursor })) as unknown as { status: string; more?: boolean; events: { kind: string }[] };
    expect(page).toMatchObject({ status: 'mail', more: true });
    expect(page.events.some((e) => e.kind === 'answered')).toBe(false);
    expect((await wait({ minutes: 5, events: 'answers' })).status).toBe('answered');
    expect((await wait({ minutes: 5, events: 'answers' })).status).toBe('no_mail');
  }, 120_000);

  it('a page of events with the first answer to a message leaves the second one to a later wait', async () => {
    const start = (await wait({ until: '2000-01-01T00:00:00Z' })) as unknown as { next_cursor: string };
    const asked = await send(me, 'alice-helper', 'Question');
    await ack(peer, asked, 'done');
    for (let i = 0; i < 99; i++) await send(peer, 'alphabot', `Task ${i}`);
    await me.call('edit', { id: asked.id, edits: [{ old_text: 'Body.', new_text: 'Body, once more.' }], message: 'again' });
    await ack(peer, { ...asked, rev: 2 }, 'done');
    const page = (await wait({ minutes: 5, since: start.next_cursor })) as unknown as { events: { id: string; rev: number; kind: string }[] };
    expect(page.events.filter((e) => e.kind === 'answered')).toMatchObject([{ id: asked.id, rev: 1 }]);
    expect((await wait({ minutes: 5, events: 'answers' })).status).toBe('answered');
  }, 120_000);

  it('the end of a watch names what is left; the level poll keeps counting reported answers', async () => {
    await answerOne();
    const first = await wait();
    expect((await wait({ until: '2000-01-01T00:00:00Z' })).text).toBe(
      `Watch over, no new mail. 1 answered, not looked at yet: ${OUTBOX_CALL}. Look at that, then stop and report.`,
    );
    expect(first.status).toBe('answered');
    const poll = (await (await fetch(`${h.url}/api/v1/inbox`, { headers: { authorization: `Bearer ${w.tokens.alphabot}` } })).json()) as { answered: number };
    expect(poll.answered).toBe(1);
  });

  it('events="answers" with unread mail says so instead of "No mail"', async () => {
    await send(peer, 'alphabot', 'Task');
    const r = await wait({ minutes: 5, events: 'answers' });
    expect(r.status).toBe('no_mail');
    expect(r.text).toMatch(/^No new mail\. .*1 waiting: handoff_inbox\./);
  });

  it('with a cursor: an answer event is described as the answer, not as the older unread mail; mail already handled is not announced', async () => {
    const old = await send(peer, 'alphabot', 'Old task');
    const c = (await wait({ until: '2000-01-01T00:00:00Z' })) as Wait & { text: string; next_cursor: string };
    await answerOne();
    const a = await wait({ minutes: 5, since: c.next_cursor });
    expect(a.text).toMatch(/^Answered: "Question" done by alice-helper/);
    await ack(me, old, 'done');
    const m = await send(peer, 'alphabot', 'Handled elsewhere');
    await ack(me, m, 'done');
    const r = await wait({ minutes: 5, since: (a as unknown as { next_cursor: string }).next_cursor });
    expect(r.status).toBe('mail');
    expect(r.text).toMatch(/^The mail since your cursor is already received or handled\./);
    expect(await inbox()).toEqual([]);
  });

  it('an empty inbox mentions answers not looked at, and only then', async () => {
    const text = async () => (JSON.parse((await me.raw('handoff_inbox')).text) as { rendered: string }).rendered;
    await me.call('start_here');
    expect(await text()).toBe('Inbox for alphabot: empty.\nNothing to do. Send with handoff_send.');
    await answerOne();
    expect(await text()).toBe(`Inbox for alphabot: empty.\n1 answered, not looked at yet: ${OUTBOX_CALL}.`);
    // Other people's answers are not counted.
    expect((await w.client('betabot').call<{ outbox_answered?: number }>('handoff_inbox')).outbox_answered).toBeUndefined();
  });
});
