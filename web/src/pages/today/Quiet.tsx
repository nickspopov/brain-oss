// The quiet state of Today (spec §6.7): AllClear with this week's handled count, Continue reading (recents) and Open
// between agents (conversations); and the first-run card (§7) when there is nothing at all yet.
import { Link } from 'react-router';
import type { ConversationThread, HandledWeek, RecentsOut } from '../../api/today';
import { tx } from '../../i18n';
import { useDisplayOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { AllClear } from '../../ui/AllClear';
import { AvatarPair } from '../../ui/Avatar';
import { ButtonLink } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Icon } from '../../ui/Icon';
import { SectionHeader } from '../../ui/SectionHeader';
import { activityWhen, ageLabel, readWhen } from './words';

const t = tx.today;

export function Handled({ week, now }: { week: HandledWeek; now: number }) {
  const any = week.messages + week.proposals > 0;
  return (
    <AllClear
      summary={
        any ? (
          <>
            {t.handledWeek(week.messages, week.proposals)}
            {week.last && (
              <>
                {' '}
                {t.lastOne}
                <b>{week.last.title}</b>, {t.decision[week.last.decision]} {activityWhen(week.last.at, now).toLowerCase()}.
              </>
            )}
          </>
        ) : (
          t.nothingThisWeek
        )
      }
      action={
        <ButtonLink to={`${routes.activity()}?actor=me`} icon="clock">
          {t.showHandled}
        </ButtonLink>
      }
    />
  );
}

export function ContinueReading({ items, now, spaceName }: { items: RecentsOut['items']; now: number; spaceName: (s: string) => string }) {
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="today-reading">
      <SectionHeader id="today-reading" label={t.continueReading} more={{ to: routes.library(), label: t.library }} />
      <Card as="ul" flush className="today-rows">
        {items.map((r) => (
          <li key={r.doc.id}>
            <Link className="r" to={routes.doc(r.doc.space, r.doc.path)}>
              <span className="ic">
                <Icon name="doc" />
              </span>
              <span className="b">
                <span className="ti c2" title={r.doc.title}>
                  {r.doc.title}
                </span>
                <span className="me t1">
                  {r.new_revisions > 0 ? <span className="acc-t">{t.newRevisions(r.new_revisions)}</span> : t.notChanged} · {spaceName(r.doc.space)} · {t.readWhen(readWhen(r.read_at, now))}
                </span>
              </span>
              <span className="st">{t.revisions(r.doc.rev)}</span>
            </Link>
          </li>
        ))}
      </Card>
    </section>
  );
}

export function OpenBetween({ threads, me, now, spaceName }: { threads: ConversationThread[]; me: string; now: number; spaceName: (s: string) => string }) {
  const display = useDisplayOf();
  if (threads.length === 0) return null;
  const name = (n: string) => (n === me ? t.you : display(n));
  return (
    <section aria-labelledby="today-between">
      <SectionHeader id="today-between" label={t.openBetween} count={threads.length} more={{ to: routes.people(), label: t.peopleAgents }} />
      <Card as="ul" flush className="today-rows">
        {threads.map((c) => {
          const [a, b] = c.participants;
          const waiter = c.waiting_on === a ? b : a;
          const since = c.waiting_since ?? c.last_at;
          const long = now - since >= 5 * 86_400_000;
          return (
            <li key={c.thread_id}>
              <Link className="r" to={`/c/${encodeURIComponent(c.thread_id)}`}>
                <AvatarPair a={{ id: waiter, name: display(waiter), person: waiter === me }} b={{ id: c.waiting_on ?? b, name: display(c.waiting_on ?? b) }} />
                <span className="b">
                  <span className="ti c2" title={c.title}>
                    {c.title}
                  </span>
                  <span className="me t1">
                    {t.waitsFor(name(waiter), name(c.waiting_on ?? b))} · {spaceName(c.space)}
                  </span>
                </span>
                <span className={long ? 'st wait' : 'st'}>{t.notAnswered(ageLabel(now - since))}</span>
              </Link>
            </li>
          );
        })}
      </Card>
    </section>
  );
}

export function FirstRun({ admin }: { admin: boolean }) {
  return (
    <Card className="today-first">
      <p>{t.firstRun}</p>
      {admin ? (
        <ButtonLink to={routes.manage.connect()} variant="primary" icon="plus">
          {t.connectAgent}
        </ButtonLink>
      ) : (
        <ButtonLink to={routes.library()} variant="primary" icon="library">
          {t.openLibrary}
        </ButtonLink>
      )}
    </Card>
  );
}
