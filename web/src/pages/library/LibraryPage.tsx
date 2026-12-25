// Library (spec §2.1 `/library`, `/library/homes`, `/library/archived`, `/s/:space`; §8 phone): the space list and the
// open space side by side; on a phone the list is the screen and a space opens on its own screen.
import './library.css';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { api } from '../../api/client';
import { useHomes, usePinsAvailable, useUnsorted } from '../../api/library';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { useSession } from '../../session';
import { cx } from '../../ui/cx';
import { FolderPane } from './FolderPane';
import { InlineError, NotFound } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { useTopBar } from '../../ui/TopBar';
import { PHONE_QUERY, useMedia } from '../../ui/useMedia';
import { SpaceList } from './SpaceList';
import { SpacePane } from './SpacePane';

const t = tx.library.list;

/** `folder`: a folder of the space in place of the whole space. */
export function LibraryPage({ space, folder }: { space?: string; folder?: string }) {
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
  const openSlug = space;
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
        ...(space && name ? [{ label: name, to: routes.space(space) }] : []),
        ...(space && folder ? folder.split('/').map((label, i, segs) => ({ label, to: routes.doc(space, segs.slice(0, i + 1).join('/')) })) : []),
      ].map((c, i, arr) => (i === arr.length - 1 ? { label: c.label } : c)),
      ...(space ? { back: !folder ? routes.library() : folder.includes('/') ? routes.doc(space, folder.slice(0, folder.lastIndexOf('/'))) : routes.space(space) } : {}),
    },
    [space, folder, name, isHome, pathname, info?.archived],
  );

  // On a wide screen `/library` goes on to a space: the first pinned one, else the one changed last. A space and not its
  // newest document: reading a document whole marks it as read, and nobody asked for it yet.
  if (!phone && pathname === routes.library() && q.data && !recent.isPending) {
    const live = all.filter((s) => !s.archived);
    const plain = live.filter((s) => !homes.has(s.slug));
    const pinned = plain.filter((s) => s.pinned).sort((a, b) => (a.pin_order ?? 0) - (b.pin_order ?? 0));
    const changed = [...last.keys()].map((slug) => plain.find((s) => s.slug === slug)).find(Boolean);
    const first = pinned[0] ?? changed ?? plain[0] ?? live[0];
    if (first) return <Navigate to={routes.space(first.slug)} replace />;
  }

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
        (info && folder ? (
          <FolderPane key={folder} space={info.slug} folder={folder} spaceName={name ?? info.slug} />
        ) : info ? (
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
              {recent.isPending && pathname === routes.library() ? <Skeleton rows={6} label={t.loading} /> : <p className="empty">{t.pick}</p>}
            </div>
          )
        ))}
    </div>
  );
}
