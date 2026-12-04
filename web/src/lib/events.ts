// The note under a digest event (`note: {code, args}`, spec §9.3.4) in words, shared by Today, All activity and the
// agent page. The arguments are template values built by the server (counts, an epoch-ms time): they are never shown
// raw — a code this client does not know shows no note at all.
import { tx } from '../i18n';

const t = tx.people.ev;
const clockFmt = new Intl.DateTimeFormat(tx.people.dateLocale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** "1 message sent", "4 messages sent, 4 received, until 17:10", "restored from an earlier revision", or undefined. */
export function noteText(note: { code: string; args: readonly string[] } | undefined, count: number): string | undefined {
  if (note?.code === 'mail.thread') {
    const [sent, received, until] = note.args;
    const u = Number(until);
    return t.mailNote(Number(sent) || count, Number(received) || 0, Number.isFinite(u) && u > 0 ? clockFmt.format(new Date(u)) : '—');
  }
  if (note?.code === 'doc.restored') return t.restored;
  return undefined;
}
