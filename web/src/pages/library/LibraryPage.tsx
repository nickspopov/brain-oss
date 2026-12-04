// Library (spec §2.1 `/library`, `/library/homes`, `/library/archived`, `/s/:space`; §8 phone): the space list and the
// open space side by side; on a phone the list is the screen and a space opens on its own screen.
import './library.css';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { api } from '../../api/client';
import { useHomes, usePinsAvailable, useUnsorted } from '../../api/library';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { useSession } from '../../session';
import { cx } from '../../ui/cx';
import { InlineError, NotFound } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { useTopBar } from '../../ui/TopBar';
import { PHONE_QUERY, useMedia } from '../../ui/useMedia';
import { SpaceList } from './SpaceList';
import { SpacePane } from './SpacePane';

const t = tx.library.list;

export function LibraryPage({ space }: { space?: string }) {
  const principal = useSession().data;
  const isAdmin = principal?.admin === true;
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const phone = useMedia(PHONE_QUERY);
  const q = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const homes = useHomes(isAdmin, q.data?.spaces);
  const unsorted = useUnsorted(homes.size > 0);
  const pinsAvailable = usePinsAvailable();
  // The last change per space (one `activity` call over everything visible).
  const recent = useQuery({ queryKey: ['activity', { library: true }], queryFn: () => api.activity({ limit: 200 }), retry: false, staleTime: 30_000 });
  const last = new Map<string, string>();
  for (const it of recent.data?.items ?? []) if (!last.has(it.doc.space)) last.set(it.doc.space, it.created_at);

  const all = q.data?.spaces ?? [];
  const pinned = pinsAvailable ? all.filter((s) => s.pinned && !s.archived && !homes.has(s.slug)).sort((a, b) => (a.pin_order ?? 0) - (b.pin_order ?? 0)) : [];
  // `/library` opens the first pinned space on a wide screen (spec §2.1); a phone shows the list only.
  const openSlug = space ?? (!phone && pathname === routes.library() ? pinned[0]?.slug : undefined);
  const info = openSlug ? all.find((s) => s.slug === openSlug) : undefined;
  const home = openSlug ? homes.get(openSlug) : undefined;
  const isHome = !!home;

  const [homesOwn, setHomesOwn] = useState(false);
  const [archivedOwn, setArchivedOwn] = useState(false);
  const homesOpen = pathname === routes.libraryHomes() || isHome || homesOwn;
  const archivedOpen = pathname === routes.libraryArchived() || !!info?.archived || archivedOwn;
  const atList = pathname.startsWith('/library');
  const toggle = (which: 'homes' | 'archived') => (open: boolean) => {
    if (which === 'homes') setHomesOwn(open);
    else setArchivedOwn(open);
    // On the list's own addresses the group's state is the address (back and reload keep it).
    if (atList) navigate(open ? (which === 'homes' ? routes.libraryHomes() : routes.libraryArchived()) : routes.library(), { replace: true });
  };

  const name = home ? t.homeOf(home.name) : info?.name;
  useTopBar(
    {
      crumbs: [
        { label: tx.shell.library, to: routes.library() },
        ...(isHome || pathname === routes.libraryHomes() ? [{ label: t.homes, to: routes.libraryHomes() }] : []),
        ...(pathname === routes.libraryArchived() || info?.archived ? [{ label: t.archived, to: routes.libraryArchived() }] : []),
        ...(space && name ? [{ label: name }] : []),
      ].map((c, i, arr) => (i === arr.length - 1 ? { label: c.label } : c)),
      ...(space ? { back: routes.library() } : {}),
    },
    [space, name, isHome, pathname, info?.archived],
  );

  const showList = !phone || !space;
  return (
    <div className={cx('lib', !space && 'phone-list')}>
      {showList &&
        (q.isPending ? (
          <section className="lib-list" aria-label={t.loading}>
            <Skeleton rows={6} label={t.loading} />
          </section>
        ) : q.isError ? (
          <section className="lib-list">
            <InlineError message={t.loadFailed} onRetry={() => void q.refetch()} />
          </section>
        ) : (
          <SpaceList
            spaces={all}
            homes={homes}
            unsorted={unsorted.data}
            last={last}
            selected={openSlug}
            pinsAvailable={pinsAvailable}
            homesOpen={homesOpen}
            onHomes={toggle('homes')}
            archivedOpen={archivedOpen}
            onArchived={toggle('archived')}
            titleLevel={space && info ? 2 : 1}
            canCreate={isAdmin}
          />
        ))}
      {q.data &&
        (info ? (
          <SpacePane
            key={info.slug}
            info={info}
            home={home}
            isAdmin={isAdmin}
            pinsAvailable={pinsAvailable}
            unsorted={home ? (unsorted.data ? unsorted.data.items.filter((i) => i.space === info.slug) : undefined) : undefined}
          />
        ) : space ? (
          <div className="lib-main">
            <NotFound />
          </div>
        ) : (
          !phone && (
            <div className="lib-main">
              <p className="empty">{t.pick}</p>
            </div>
          )
        ))}
    </div>
  );
}
