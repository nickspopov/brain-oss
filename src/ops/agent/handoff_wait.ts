// handoff_wait: a bounded wait
// for mail with the clock on the server. Stateless for the client: the deadline travels in `until`,
// every result names the exact next call.
import { z } from 'zod';
import { invalidInput } from '../../core/errors.js';
import { boxMessages, hintTitle } from '../../core/inbox.js';
import { CURSOR_MAX, EVENTS_FILTERS, headCursor, levelMatches, pollSince, type EventsFilter, type MailEventsPage } from '../../core/mailevents.js';
import {
  forgetWatch,
  mailState,
  rememberReported,
  rememberWatch,
  repeatedMail,
  unreportedAnswers,
  waitForEvents,
  waitForMail,
  watchMinutes,
  type MailState,
} from '../../core/watch.js';
import { contextFor, type AccessContext } from '../../core/guard.js';
import { defineOp } from '../define.js';
import { readerKey } from './common.js';

export const HANDOFF_WAIT_DESCRIPTION = [
  'Wait for mail. Blocks up to 50 seconds and returns the moment a message arrives for you or one you sent is answered.',
  'Asked to "watch / monitor / keep an eye on your inbox for N minutes"? Call `handoff_wait(minutes=N)` once. Every result tells you the exact next call. Make that call and nothing else until the result says the watch is over. Do not sleep between calls and do not call `handoff_inbox` in a loop — this tool does the waiting.',
  'If you can run shell commands, use one command instead: `inbox-poll.sh --wait <seconds>` (no turns spent while waiting; get it from `<Brain URL>/inbox-poll.sh`).',
  "If you run on a schedule (cron, heartbeat), don't watch: put `inbox-poll.sh` in front of your wake-up.",
  'minutes: 1–120, first call only. until: copy from the previous result.',
].join('\n');

export const MAX_WATCH_MINUTES = 120;
const MINUTE = 60_000;
/** Slack for clocks and copying: an `until` this far beyond 120 minutes is still accepted. */
const UNTIL_SLACK_MS = 2 * MINUTE;

export const UNHANDLED_MAIL = "You have unhandled mail; waiting won't help. Handle it first:";

const Newest = z.object({
  id: z.string(),
  space: z.string(),
  /** Canonical space of the message. */
  canonical_space: z.string(),
  from: z.string(),
  /** null for mail from an external principal (its title is never echoed here). */
  title: z.string().nullable(),
  external: z.boolean(),
  /** Head revision: the expected_rev of handoff_ack. */
  rev: z.number().int(),
  /** For an answer: done or declined, and by whom. */
  resolution: z.enum(['done', 'declined']).optional(),
  by: z.string().optional(),
});

const WaitOutput = z.object({
  /** mail: a message waits for you; answered: one you sent was answered; no_mail: call again; over: the watch ended; unhandled: read and ack newest first. */
  status: z.enum(['mail', 'answered', 'no_mail', 'over', 'unhandled']),
  until: z.string(),
  minutes_left: z.number().int(),
  waiting: z.number().int(),
  /** Your sent messages answered since your last handoff_inbox(box="out"), reported by a wait or not. */
  answered: z.number().int(),
  /** Messages you received and have not finished; they do not end a wait. */
  open: z.number().int(),
  newest: Newest.nullable(),
  /** The exact next call (unhandled: the read of the message), or null when the watch is over. */
  next_call: z.string().nullable(),
  /** Length of the watch when known (this process started it). */
  watch_minutes: z.number().int().nullable(),
  /** Opaque position after this result; pass it as `since` to get only later events. */
  next_cursor: z.string(),
  /** With `since`: what changed after the cursor (or the level snapshot on resync). */
  events: z.array(z.object({ id: z.string(), rev: z.number().int(), kind: z.enum(['inbound', 'updated', 'answered']), space: z.string() })).optional(),
  /** More events after this page: call again with next_cursor. */
  more: z.literal(true).optional(),
  /** The cursor could not be used (expired, invalid, another principal's or filter's): events is the full current state. */
  resync: z.literal(true).optional(),
});
type WaitOut = z.output<typeof WaitOutput>;

const isoSec = (t: number): string => new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z');

function newestMail(st: MailState): z.output<typeof Newest> | null {
  const w = st.waiting[0];
  if (!w) return null;
  return { id: w.doc_id, space: w.space_slug, canonical_space: w.space_slug, from: w.sender_name, title: hintTitle(w), external: w.sender_external === 1, rev: w.head_rev };
}

function newestAnswer(st: MailState): z.output<typeof Newest> | null {
  const a = st.answered[0];
  if (!a) return null;
  return {
    id: a.doc_id,
    space: a.space_slug,
    canonical_space: a.space_slug,
    from: a.recipient_name,
    title: a.title,
    external: a.recipient_external === 1,
    rev: a.head_rev,
    resolution: a.resolution ?? 'done',
    by: a.resolver_name ?? a.recipient_name,
  };
}

export const handoffWaitOp = defineOp({
  name: 'handoff_wait',
  summary: 'Wait for mail (up to 50 s per call); for "watch your inbox for N minutes".',
  description: HANDOFF_WAIT_DESCRIPTION,
  input: z
    .object({
      minutes: z.number().int().min(1).max(MAX_WATCH_MINUTES).optional(),
      until: z.string().min(1).max(40).optional(),
      // An unusable cursor is answered with resync, never refused: only the length is bounded here.
      since: z.string().max(CURSOR_MAX * 4).optional().describe('Optional: next_cursor of an earlier result; then only events after it wake you.'),
      events: z.enum(EVENTS_FILTERS as [EventsFilter, ...EventsFilter[]]).optional().describe('Optional: inbox (mail to you), answers (your sent mail answered) or both (default).'),
    })
    .strict(),
  output: WaitOutput,
  effect: 'read',
  requires: 'any',
  expose: ['mcp', 'mcpl', 'rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: async (ctx, input): Promise<WaitOut> => {
    const core = ctx.core;
    const me = ctx.principal;
    const start = core.now();
    let until: number;
    if (input.until !== undefined) {
      until = Date.parse(input.until);
      if (!Number.isFinite(until) || !/^\d{4}-\d\d-\d\dT/.test(input.until)) throw invalidInput('until', 'Copy until from the previous result (ISO time).');
      if (until > start + MAX_WATCH_MINUTES * MINUTE + UNTIL_SLACK_MS) throw invalidInput('until', `At most ${MAX_WATCH_MINUTES} minutes ahead.`);
    } else if (input.minutes !== undefined) {
      until = Math.floor((start + input.minutes * MINUTE) / 1000) * 1000;
      rememberWatch(core, me.id, until, input.minutes);
    } else {
      until = Math.floor((start + core.config.limits.inboxWaitMaxMs) / 1000) * 1000;
    }
    const minutes = watchMinutes(core, me.id, until) ?? (input.minutes ?? null);
    const filter: EventsFilter = input.events ?? 'both';
    const since = input.since;
    interface Snap {
      st: MailState;
      open: number;
      cursor: string;
      page?: MailEventsPage;
    }
    // Level state and cursor from one synchronous read: a consistent snapshot.
    const snap = (c: AccessContext): Snap => {
      const st = mailState(c);
      const open = boxMessages(c, 'in', false).length - st.waiting.length;
      if (since === undefined) return { st, open, cursor: headCursor(c, filter) };
      const page = pollSince(c, filter, since);
      return { st, open, cursor: page.next_cursor, page };
    };
    const result = (status: WaitOut['status'], sn: Snap): WaitOut => {
      const now = core.now();
      const left = Math.max(0, Math.ceil((until - now) / MINUTE));
      const over = until - now <= 0;
      if (status === 'over') forgetWatch(core, me.id);
      // Both texts name the unseen answers, a page of events only its own. A wait for the inbox alone leaves them to the
      // wait that asks for them.
      if ((status === 'mail' || status === 'answered') && filter !== 'inbox') {
        // A message can be answered again after a change: an event is the answer to its revision. A resync page is the
        // state now and gives the head revision instead.
        const { page } = sn;
        const onPage = page?.events.filter((e) => e.kind === 'answered');
        rememberReported(core, readerKey(ctx.caller), sn.st.answered, (r) => !onPage || onPage.some((e) => e.id === r.doc_id && (page?.resync === true || e.rev === r.resolved_rev)));
      }
      const mail = status === 'answered' || filter === 'answers' ? null : newestMail(sn.st);
      const newest = mail ?? (status === 'mail' || filter === 'inbox' ? null : newestAnswer(sn.st));
      const more = [since !== undefined ? `since="${sn.cursor}"` : '', input.events !== undefined ? `events="${filter}"` : ''].filter(Boolean).join(', ');
      const waitAgain = status === 'over' || (over && status !== 'no_mail') ? null : `handoff_wait(until="${isoSec(until)}"${more ? `, ${more}` : ''})`;
      return {
        status,
        until: isoSec(until),
        minutes_left: left,
        waiting: sn.st.waiting.length,
        answered: sn.st.answered.length,
        open: sn.open,
        newest,
        next_call: status === 'unhandled' && newest ? readCall(newest.id) : waitAgain,
        watch_minutes: minutes,
        next_cursor: sn.cursor,
        ...(sn.page ? { events: sn.page.events } : {}),
        ...(sn.page?.more ? { more: true as const } : {}),
        ...(sn.page?.resync ? { resync: true as const } : {}),
      };
    };
    if (since !== undefined) {
      // Cursor mode: wake on events after the cursor; a resync always answers at once (fail towards waking).
      const eventStatus = (sn: Snap): WaitOut['status'] | undefined => {
        const ev = sn.page?.events ?? [];
        if (ev.some((e) => e.kind !== 'answered')) return 'mail';
        if (ev.length > 0) return 'answered';
        if (sn.page?.resync) return until - core.now() <= 0 ? 'over' : 'no_mail';
        return undefined;
      };
      let sn = snap(ctx);
      const first = eventStatus(sn);
      if (first) return result(first, sn);
      if (until - start <= 0) return result('over', sn);
      await waitForEvents(core, me, ctx.caller.tokenId, until - start, filter, since, ctx.caller.signal);
      sn = snap(contextFor(core, me));
      return result(eventStatus(sn) ?? (until - core.now() <= 0 ? 'over' : 'no_mail'), sn);
    }
    /** Why a wait ends now: unread mail, or an answer no wait has reported yet. */
    const fresh = (answered: MailState['answered']) => unreportedAnswers(core, readerKey(ctx.caller), answered);
    const levelStatus = (st: MailState, now: number): WaitOut['status'] | undefined => {
      const w = filter === 'answers' ? undefined : st.waiting[0];
      if (w) return repeatedMail(core, me.id, `${w.doc_id}:${w.content_rev}`, now) ? 'unhandled' : 'mail';
      return levelMatches(0, fresh(st.answered).length, filter) ? 'answered' : undefined;
    };
    const first = snap(ctx);
    const status = levelStatus(first.st, start);
    if (status) return result(status, first);
    if (until - start <= 0) return result('over', first);
    const out = await waitForMail(core, me, ctx.caller.tokenId, until - start, ctx.caller.signal, filter, fresh);
    const sn = snap(contextFor(core, me));
    // Timeout, superseded by a newer wait, client gone or shutdown: no mail.
    return result((out.reason === 'mail' ? levelStatus(sn.st, core.now()) : undefined) ?? (until - core.now() <= 0 ? 'over' : 'no_mail'), sn);
  },
  render: renderWait,
  isolation: {
    kind: 'inputs',
    // A deadline in the past answers at once (the walk must not park).
    build: () => ({ addressed: [], broad: [{ until: '2000-01-01T00:00:00Z' }] }),
  },
});

/** Result texts. */
export function renderWait(o: WaitOut): string {
  const text = renderLevel(o);
  if (o.events === undefined) return text;
  const tail = o.resync
    ? ' Your cursor could not be used (expired or not yours): this is the full current state; continue with the new cursor.'
    : o.events.length > 0
      ? ` ${o.events.length} event(s) since your cursor${o.more ? ', more after them' : ''}.`
      : '';
  return `${text}${tail}`;
}

const readCall = (id: string): string => `read("${id}")`;
/** The calls that handle a message: read it, then acknowledge the revision read. */
const handleCalls = (n: { id: string; rev: number }): string => `${readCall(n.id)}, then handoff_ack(id="${n.id}", expected_rev=${n.rev}, status="received")`;

/** What else is left in the boxes, each with the call that shows it; '' when nothing is. */
function leftText(o: WaitOut, besides?: 'mail' | 'answers'): string {
  const parts: string[] = [];
  if (besides !== 'mail' && o.waiting > 0) parts.push(`${o.waiting} waiting: handoff_inbox.`);
  if (o.open > 0) parts.push(`${o.open} received but not finished: handoff_inbox lists ${o.open === 1 ? 'it' : 'them'}.`);
  if (besides !== 'answers' && o.answered > 0) parts.push(`${o.answered} answered, not looked at yet: handoff_inbox(box="out").`);
  return parts.map((p) => ` ${p}`).join('');
}

function renderLevel(o: WaitOut): string {
  const keep = o.next_call !== null ? ` To keep watching (${o.minutes_left} min left): ${o.next_call}.` : ' The watch is over.';
  const n = o.newest;
  switch (o.status) {
    case 'no_mail': {
      const left = leftText(o);
      return `${left ? 'No new mail.' : 'No mail.'} ${o.minutes_left} min left.${left} Call ${o.next_call ?? `handoff_wait(until="${o.until}")`} now.`;
    }
    case 'over': {
      const left = leftText(o);
      const end = `Watch over${o.watch_minutes !== null ? ` (${o.watch_minutes} min)` : ''}`;
      return left ? `${end}, no new mail.${left} Look at that, then stop and report.` : `${end}, no mail. Stop and report that nothing arrived.`;
    }
    case 'unhandled':
      return `${UNHANDLED_MAIL} ${n ? handleCalls(n) : 'handoff_inbox'}. Then call handoff_wait again with the same until.`;
    case 'mail': {
      if (!n) return `The mail since your cursor is already received or handled.${leftText(o)}${keep}`;
      const what = n.external || n.title === null ? `Mail from external agent ${n.from} (${n.space}).` : `Mail: ${JSON.stringify(n.title)} from ${n.from} (${n.space}).`;
      const more = o.waiting > 1 ? ` ${o.waiting} waiting in all: handoff_inbox lists them.` : '';
      return `${what} ${handleCalls(n)}.${more}${leftText(o, 'mail')}${keep}`;
    }
    case 'answered': {
      if (!n) return `The answer since your cursor was already seen: handoff_inbox(box="out", include_done=true) lists it.${leftText(o, 'answers')}${keep}`;
      const more = o.answered > 1 ? ` (${o.answered} answers in all)` : '';
      return `Answered: ${JSON.stringify(n.title)} ${n.resolution ?? 'done'} by ${n.by ?? n.from} (${n.space}). See handoff_inbox(box="out")${more}.${leftText(o, 'answers')}${keep}`;
    }
  }
}
