// The rail of Today (spec §6.6, §6.7.6): Changed documents (the existing `activity`, grouped per document here) and
// Agent activity (one row per agent with a notable act in 7 days, newest first, at most 6).
import { Link } from 'react-router';
import type { ChangedDoc, DigestEvent } from '../../api/today';
import { tx } from '../../i18n';
import { useAvatarOf, useDisplayOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { ActivityRow } from '../../ui/ActivityRow';
import { Avatar } from '../../ui/Avatar';
import { Icon } from '../../ui/Icon';
import { InlineError } from '../../ui/InlineError';
import { RailRow } from '../../ui/RailRow';
import { SectionHeader } from '../../ui/SectionHeader';
import { Skeleton } from '../../ui/Skeleton';
import { Sentence } from './Since';
import { activityWhen, shortWhen } from './words';

const t = tx.today;
export const AGENTS_MAX = 6;

interface Block<T> {
  data: T | undefined;
  error: boolean;
  retry: () => void;
}

export function ChangedDocuments({ block, now, spaceName }: { block: Block<ChangedDoc[]>; now: number; spaceName: (s: string) => string }) {
  const display = useDisplayOf();
  return (
    <section aria-labelledby="today-changed">
      <SectionHeader id="today-changed" label={t.changedDocs} more={{ to: routes.library(), label: t.library }} />
      {block.error ? (
        <InlineError message={t.railFailed} onRetry={block.retry} retryLabel={tx.ui.retry} />
      ) : !block.data ? (
        <Skeleton rows={3} label={t.changedDocs} />
      ) : block.data.length === 0 ? (
        <p className="today-empty">{t.noChangedDocs}</p>
      ) : (
        <ul className="today-rail-list">
          {block.data.map((c) => (
            <RailRow
              key={c.doc.id}
              to={routes.doc(c.doc.space, c.doc.path)}
              lead={<Icon name="doc" />}
              title={c.doc.title}
              titleFull={c.doc.title}
              meta={
                <>
                  {[spaceName(c.doc.space), c.authors.map(display).join(', '), c.created ? t.isNew : c.edits > 1 ? t.edits(c.edits) : ''].filter(Boolean).join(' · ')}
                  {c.flagged && (
                    <>
                      {' · '}
                      <span className="warn-t">{t.flaggedShort}</span>
                    </>
                  )}
                </>
              }
              right={shortWhen(c.last_at, now)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

export function AgentActivity({ block, now, spaceName }: { block: Block<DigestEvent[]>; now: number; spaceName: (s: string) => string }) {
  const avatarOf = useAvatarOf();
  const rows = block.data?.slice(0, AGENTS_MAX) ?? [];
  const more = (block.data?.length ?? 0) - rows.length;
  return (
    <section aria-labelledby="today-agents">
      <SectionHeader id="today-agents" label={t.agentActivity} more={{ to: routes.activity(), label: t.allActivity }} />
      {block.error ? (
        <InlineError message={t.railFailed} onRetry={block.retry} retryLabel={tx.ui.retry} />
      ) : !block.data ? (
        <Skeleton rows={3} label={t.agentActivity} />
      ) : rows.length === 0 ? (
        <p className="today-empty">{t.noAgentActivity}</p>
      ) : (
        <ul>
          {rows.map((e) => (
            <ActivityRow key={e.id} avatar={<Avatar {...avatarOf(e.actor.name, e.actor.kind, e.actor.external)} />} meta={`${activityWhen(e.last_at, now)} · ${spaceName(e.space)}`}>
              <Sentence e={e} spaceName={spaceName} />
            </ActivityRow>
          ))}
          {more > 0 && (
            <li className="act quiet">
              <span className="lead">
                <Icon name="right" size="sm" />
              </span>
              <p>
                {t.andMoreAgents(more)} ·{' '}
                <Link className="link" to={routes.activity()}>
                  {t.allActivity}
                </Link>
              </p>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
