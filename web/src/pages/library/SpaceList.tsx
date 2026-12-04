// The Library's space list (spec §2.1, §4 SpaceRow/GroupRow, §7): filter · Pinned · Other spaces · Agent homes
// (collapsed) · Archived (superadmin). Rules show as tags only when they differ from the defaults.
import { useState } from 'react';
import type { SpaceInfo } from '../../api/types';
import type { Home, UnsortedOut } from '../../api/library';
import { SpaceBadges } from '../../components/SpaceBadges';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { ButtonLink } from '../../ui/Button';
import { GroupRow } from '../../ui/GroupRow';
import { Icon } from '../../ui/Icon';
import { SpaceGlyph, SpaceRow } from '../../ui/SpaceRow';
import { Tag } from '../../ui/Tag';
import { shortWhen } from './time';

const t = tx.library.list;

export interface SpaceListProps {
  spaces: SpaceInfo[];
  homes: Map<string, Home>;
  unsorted: UnsortedOut | undefined;
  /** Last change per space slug (ISO), from `activity`. */
  last: Map<string, string>;
  selected: string | undefined;
  pinsAvailable: boolean;
  homesOpen: boolean;
  onHomes: (open: boolean) => void;
  archivedOpen: boolean;
  onArchived: (open: boolean) => void;
  /** The list is the page's main heading (/library without an open space). */
  titleLevel: 1 | 2;
  canCreate: boolean;
}

function matches(s: SpaceInfo, home: Home | undefined, q: string): boolean {
  if (!q) return true;
  const hay = `${s.name} ${s.slug} ${s.description} ${home ? `${home.name} ${home.of}` : ''}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export function SpaceList(p: SpaceListProps) {
  const [q, setQ] = useState('');
  const sortCount = new Map((p.unsorted?.spaces ?? []).map((s) => [s.space, s]));
  const label = (s: SpaceInfo) => p.homes.get(s.slug)?.name ?? s.name;
  const visible = p.spaces.filter((s) => matches(s, p.homes.get(s.slug), q.trim())).sort((a, b) => label(a).localeCompare(label(b), tx.locale));
  const archived = visible.filter((s) => s.archived);
  const live = visible.filter((s) => !s.archived);
  const homes = live.filter((s) => p.homes.has(s.slug));
  const plain = live.filter((s) => !p.homes.has(s.slug));
  const pinned = p.pinsAvailable ? plain.filter((s) => s.pinned).sort((a, b) => (a.pin_order ?? 0) - (b.pin_order ?? 0)) : [];
  const other = p.pinsAvailable ? plain.filter((s) => !s.pinned) : plain;
  const homeNotes = homes.reduce((n, s) => n + (sortCount.get(s.slug)?.count ?? 0), 0);
  const H = p.titleLevel === 1 ? 'h1' : 'h2';

  const row = (s: SpaceInfo) => {
    const home = p.homes.get(s.slug);
    const sort = sortCount.get(s.slug);
    const last = p.last.get(s.slug);
    const description = home && sort ? t.toSortOldest(sort.count, sort.oldest.age_days) : s.description;
    return (
      <SpaceRow
        key={s.slug}
        to={routes.space(s.slug)}
        lead={home ? <Avatar id={home.of} name={home.of} /> : <SpaceGlyph name={s.name} />}
        name={home ? home.name : s.name}
        selected={s.slug === p.selected}
        muted={!!s.archived}
        warn={!!home && !!sort && sort.oldest.age_days > 14}
        description={
          // One flex line: the rule tags shrink (each ellipsizes) and the description keeps its share, so a row with
          // several tags (Shared: Review: custom + protected paths) still shows its description.
          <span className="lib-ds">
            <SpaceBadges space={s} />
            {description && <span className="t1">{description}</span>}
          </span>
        }
        last={last ? shortWhen(last) : undefined}
      />
    );
  };

  return (
    <section className="lib-list" aria-labelledby="lib-list-h">
      <H id="lib-list-h" className="sr-only">
        {t.title}
      </H>
      <label className="field">
        <Icon name="search" />
        <span className="sr-only">{t.filter}</span>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t.filterPlaceholder} />
      </label>
      {p.spaces.length === 0 && (
        <div className="hint">
          <p>{t.none}</p>
          {p.canCreate && (
            <ButtonLink to={routes.manage.newSpace()} icon="plus">
              {t.createSpace}
            </ButtonLink>
          )}
        </div>
      )}
      {p.spaces.length > 0 && visible.length === 0 && <p className="hint">{t.noMatch(q.trim())}</p>}
      {p.pinsAvailable && p.spaces.length > 0 && (
        <>
          <h3 className="sect">{t.pinned}</h3>
          {pinned.length > 0 ? <ul aria-label={t.pinned}>{pinned.map(row)}</ul> : <p className="hint">{t.pinHint}</p>}
        </>
      )}
      {other.length > 0 && (
        <>
          <h3 className="sect">
            {p.pinsAvailable ? t.other : t.all}
            <span className="n">{other.length}</span>
          </h3>
          <ul aria-label={p.pinsAvailable ? t.other : t.all}>{other.map(row)}</ul>
        </>
      )}
      {homes.length > 0 && (
        <GroupRow label={t.homes} count={homes.length} open={p.homesOpen} onToggle={p.onHomes} tag={homeNotes > 0 ? <Tag tone="warn">{t.toSort(homeNotes)}</Tag> : undefined}>
          <ul aria-label={t.homes}>{homes.map(row)}</ul>
        </GroupRow>
      )}
      {archived.length > 0 && (
        <GroupRow label={t.archived} count={archived.length} open={p.archivedOpen} onToggle={p.onArchived}>
          <ul aria-label={t.archived}>{archived.map(row)}</ul>
        </GroupRow>
      )}
    </section>
  );
}
