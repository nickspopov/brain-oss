// A space (`/s/:space` and its sections). Documents open in Library's right pane (pages/library); Messages, Members
// and Settings keep their screens (spec §2.1: unchanged, restyled) under the same head.
import '../pages/library/library.css';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { api } from '../api/client';
import { useHomes, usePinsAvailable } from '../api/library';
import { Notice } from '../components/DocActions';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { useMailAddress } from '../lib/mailAddress';
import { useSession } from '../session';
import { InlineError, NotFound } from '../ui/InlineError';
import { Skeleton } from '../ui/Skeleton';
import { useTopBar } from '../ui/TopBar';
import { PHONE_QUERY, useMedia } from '../ui/useMedia';
import { ThreadView } from './InboxPage';
import { LibraryPage } from './library/LibraryPage';
import { SpaceHead } from './library/SpaceHead';
import { SpaceMembers } from './space/SpaceMembers';
import { SpaceSettings } from './space/SpaceSettings';

export type SpaceTab = 'documents' | 'messages' | 'members' | 'settings';

export function SpacePage({ tab = 'documents' }: { tab?: SpaceTab } = {}) {
  const { space = '' } = useParams();
  const isAdmin = useSession().data?.admin === true;
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const info = spaces.data?.spaces.find((s) => s.slug === space);
  // A section the caller does not have (Members and Settings without the admin capability, Messages in a space without
  // messages) shows the space's documents, as in 0.4.1.
  const allowed = tab === 'messages' ? !spaces.data || !!info?.inbox : tab === 'documents' || isAdmin;
  if (tab === 'documents' || !allowed) return <LibraryPage space={space} />;
  return <SpaceSection space={space} tab={tab} />;
}

const LABEL: Record<Exclude<SpaceTab, 'documents'>, string> = { messages: tx.shell.spaceTabs.conversations, members: tx.spacePage.tabs.members, settings: tx.spacePage.tabs.settings };

/** Messages · Members · Settings of a space: the space's head, then the section (Members and Settings: admins only). */
function SpaceSection({ space, tab }: { space: string; tab: Exclude<SpaceTab, 'documents'> }) {
  const isAdmin = useSession().data?.admin === true;
  const q = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const homes = useHomes(isAdmin, q.data?.spaces);
  const pinsAvailable = usePinsAvailable();
  const mail = useMailAddress(space);
  // On a phone an open conversation is the only pane.
  const phone = useMedia(PHONE_QUERY);
  const alone = phone && mail.open;
  const info = q.data?.spaces.find((s) => s.slug === space);
  const home = homes.get(space);
  const name = home ? tx.library.list.homeOf(home.name) : info?.name;
  useTopBar(
    {
      crumbs: [{ label: tx.shell.library, to: routes.library() }, ...(name ? [{ label: name, to: routes.space(space) }] : []), { label: LABEL[tab] }],
      back: mail.open ? mail.back : routes.space(space),
    },
    [space, name, tab, mail.key],
  );
  if (q.isPending) return <Skeleton rows={4} label={tx.library.space.loading} />;
  if (q.isError) return <InlineError message={tx.library.space.loadFailed} onRetry={() => void q.refetch()} />;
  if (!info) return <NotFound />;
  return (
    <div className="sframe">
      <Notice />
      {alone ? <h1 className="sr-only">{name}</h1> : <SpaceHead info={info} home={home} isAdmin={isAdmin} pinsAvailable={pinsAvailable} />}
      <div className="body">
        {tab === 'messages' && info.inbox ? (
          <ThreadView key={space} space={space} />
        ) : tab === 'members' && isAdmin ? (
          <SpaceMembers key={space} space={space} />
        ) : tab === 'settings' && isAdmin ? (
          <SpaceSettings key={space} space={space} />
        ) : (
          <NotFound />
        )}
      </div>
    </div>
  );
}
