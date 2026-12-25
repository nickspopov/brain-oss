// The address of a mail screen (the Inbox, a space's Messages): `<list>/<conversation or message id>?tab=…`, or
// `<list>/new`. Opened from the list, Back is the browser's back; from a link elsewhere it leads to the list.
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { routes } from './routes';
import type { InboxTab } from './inbox';

const TABS: readonly string[] = ['inbox', 'sent', 'done'] satisfies InboxTab[];

/** History state of a mail address: `list` — opened from the list; `auto` — opened by the screen, not by the viewer. */
interface MailState {
  list?: boolean;
  auto?: boolean;
}

export function useMailAddress(space?: string) {
  const { message } = useParams();
  const [params] = useSearchParams();
  const { state: st, key } = useLocation();
  const state = st as MailState | null;
  const navigate = useNavigate();
  const asked = params.get('tab');
  const tab = asked !== null && TABS.includes(asked) ? (asked as InboxTab) : undefined;
  const to = (open?: string, t?: InboxTab) => (space ? routes.spaceConversations(space, open, t) : routes.inbox(open, t));
  return {
    /** Changes with every navigation. */
    key,
    /** The conversation or message in the address; undefined for the list alone and for a new message. */
    id: message === 'new' ? undefined : message,
    composing: message === 'new',
    open: message !== undefined,
    /** The folder the address names, if any. */
    tab,
    auto: state?.auto === true,
    show: (open: string | undefined, t: InboxTab | undefined, o: { replace?: boolean; auto?: boolean } = {}) =>
      void navigate(to(open, t), { replace: o.replace, state: { list: o.replace ? state?.list : true, auto: o.auto } satisfies MailState }),
    back: () => void (state?.list ? navigate(-1) : navigate(to(undefined, tab), { replace: true })),
  };
}
