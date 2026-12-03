// Redirects from the v0.4.1 addresses (spec §2.2): one table, unit-tested row by row (web/test/redirects.test.ts).
// Every redirect replaces the history entry and keeps the query string unless the row says otherwise. Without the admin
// capability /admin/* and /manage/* answer the normal not-found view instead (App.tsx), as /admin/* did in v0.4.1.

export interface RedirectRow {
  /** The old address (react-router pattern). */
  from: string;
  /** The new address, as the spec writes it. */
  to: string;
  /** Only for callers with the admin capability (others get not-found). */
  admin?: boolean;
  /**
   * The new screen does not exist yet: the old route keeps rendering a page that can show it until the named item
   * switches the row on (App.tsx), so no link lands on a screen that cannot show it.
   */
  pending?: 'W8' | 'W10';
}

export const REDIRECTS: RedirectRow[] = [
  // /inbox itself stays (the 0.4.1 Inbox, spec §2.1 round 3); only the older /handoff leads there.
  { from: '/handoff', to: '/inbox' },
  { from: '/feed', to: '/activity?space=&author=&kind=flagged (attention=1 → kind=flagged)' },
  { from: '/proposals', to: '/?only=proposals (status=open or none); /activity?kind=proposals&status=… otherwise' },
  // Read shows `?proposal=` with W8; until then /proposals/:id is Today's proposal page (pages/today/ProposalReview).
  { from: '/proposals/:id', to: '/s/:space/d/:path?proposal=:id (resolved with proposal_get)', pending: 'W8' },
  { from: '/s/:space/messages', to: '/s/:space/conversations' },
  { from: '/admin', to: '/manage', admin: true },
  // People & agents and the agent page are W9's screens; the administrators' list and overview they replaced stay at
  // these two old addresses until W10 moves them into Manage (App.tsx renders them there meanwhile).
  { from: '/admin/agents', to: '/people', admin: true, pending: 'W10' },
  { from: '/admin/agents/:name', to: '/people/:name', admin: true, pending: 'W10' },
  { from: '/admin/agents/:name/:tab', to: '/manage/agents/:name/:tab', admin: true },
  { from: '/admin/connect-agent', to: '/manage/connect', admin: true },
  { from: '/admin/audit', to: '/manage/audit', admin: true },
  { from: '/admin/groups', to: '/manage/groups', admin: true },
  { from: '/admin/settings', to: '/manage/settings', admin: true },
  { from: '/admin/access', to: '/manage/access', admin: true },
  { from: '/admin/explain', to: '/manage/access', admin: true },
  { from: '/admin/spaces', to: '/library', admin: true },
  { from: '/admin/spaces/:slug', to: '/s/:slug/settings', admin: true },
  { from: '/new-space', to: '/manage/spaces/new' },
];

const enc = encodeURIComponent;

function withQuery(path: string, params: URLSearchParams): string {
  const s = params.toString();
  return s ? `${path}?${s}` : path;
}

/** Splits a pathname into decoded segments ('/s/a%20b/messages' → ['s', 'a b', 'messages']). */
function segments(pathname: string): string[] {
  return pathname
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/**
 * The new address of an old one, or null when `pathname` is not an old address (or needs a lookup: /proposals/:id,
 * see `proposalTarget`). `search` is the query string with or without the leading '?'.
 */
export function redirectTarget(pathname: string, search = ''): string | null {
  const q = new URLSearchParams(search);
  const seg = segments(pathname.replace(/\/+$/, '') || '/');
  const path = `/${seg.join('/')}`;
  switch (path) {
    case '/handoff':
      return withQuery('/inbox', q);
    case '/feed': {
      // attention=1 → kind=flagged; space and author stay.
      const out = new URLSearchParams();
      for (const [k, v] of q) if (k !== 'attention') out.append(k, v);
      if (q.get('attention') === '1') out.set('kind', 'flagged');
      return withQuery('/activity', out);
    }
    case '/proposals': {
      const status = q.get('status');
      const rest = new URLSearchParams(q);
      rest.delete('status');
      if (status === null || status === 'open') {
        const out = new URLSearchParams({ only: 'proposals' });
        for (const [k, v] of rest) out.append(k, v);
        return withQuery('/', out);
      }
      const out = new URLSearchParams({ kind: 'proposals', status });
      for (const [k, v] of rest) out.append(k, v);
      return withQuery('/activity', out);
    }
    case '/admin':
      return withQuery('/manage', q);
    case '/admin/agents':
      return withQuery('/people', q);
    case '/admin/connect-agent':
      return withQuery('/manage/connect', q);
    case '/admin/audit':
      return withQuery('/manage/audit', q);
    case '/admin/groups':
      return withQuery('/manage/groups', q);
    case '/admin/settings':
      return withQuery('/manage/settings', q);
    case '/admin/access':
    case '/admin/explain':
      return withQuery('/manage/access', q);
    case '/admin/spaces':
      return withQuery('/library', q);
    case '/new-space':
      return withQuery('/manage/spaces/new', q);
  }
  if (seg.length === 3 && seg[0] === 's' && seg[2] === 'messages') return withQuery(`/s/${enc(seg[1]!)}/conversations`, q);
  if (seg[0] === 'admin' && seg[1] === 'agents' && seg.length === 3) return withQuery(`/people/${enc(seg[2]!)}`, q);
  if (seg[0] === 'admin' && seg[1] === 'agents' && seg.length === 4) return withQuery(`/manage/agents/${enc(seg[2]!)}/${enc(seg[3]!)}`, q);
  if (seg[0] === 'admin' && seg[1] === 'spaces' && seg.length === 3) return withQuery(`/s/${enc(seg[2]!)}/settings`, q);
  return null;
}

/** /proposals/:id once `proposal_get` answered: the document with the proposal open over it. */
export function proposalTarget(id: string, proposal: { space: string; path: string }): string {
  const path = proposal.path.split('/').map(enc).join('/');
  return `/s/${enc(proposal.space)}/d/${path}?proposal=${enc(id)}`;
}
