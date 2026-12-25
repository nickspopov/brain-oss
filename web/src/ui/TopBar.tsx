import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { api } from '../api/client';
import type { SessionPrincipal } from '../api/types';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { AccountMenu } from './AccountMenu';
import { Icon } from './Icon';
import { IconButton, IconLink } from './IconButton';

export interface Crumb {
  label: string;
  to?: string;
}

export interface TopBarState {
  /** Breadcrumb by names, never slugs; the last crumb is the page. */
  crumbs?: Crumb[];
  /** The phone's short title (default: the last crumb). */
  title?: string;
  /** Where the phone's back button goes, or what it does (default: the crumb before the last). */
  back?: string | (() => void) | null;
  /** Actions at the right of the bar. */
  actions?: ReactNode;
}

type Setter = (s: TopBarState | null) => void;
// Two contexts: screens only set (a stable function, so setting never re-renders them); the bar reads.
const SetCtx = createContext<Setter | null>(null);
const StateCtx = createContext<TopBarState | null>(null);

export function TopBarProvider({ children }: { children: ReactNode }) {
  const [state, set] = useState<TopBarState | null>(null);
  return (
    <SetCtx.Provider value={set}>
      <StateCtx.Provider value={state}>{children}</StateCtx.Provider>
    </SetCtx.Provider>
  );
}

/**
 * A screen sets its crumbs, title and actions (W7–W10); without it the bar derives crumbs from the address. `deps`
 * decide when the state is set again (as for useEffect).
 */
export function useTopBar(state: TopBarState, deps: unknown[]): void {
  const set = useContext(SetCtx);
  useLayoutEffect(() => {
    set?.(state);
    return () => set?.(null);
  }, deps);
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const SPACE_TABS: Record<string, string> = tx.shell.spaceTabs;
const MANAGE_TASKS: Record<string, string> = {
  connect: tx.shell.tasks.connect.name,
  audit: tx.shell.tasks.audit.name,
  access: tx.shell.tasks.access.name,
  groups: tx.shell.tasks.groups.name,
  spaces: tx.shell.tasks.spaces.name,
  settings: tx.shell.tasks.settings.name,
};

/** Crumbs from the address (names from the spaces list; a space without a known name shows no crumb yet). */
export function deriveCrumbs(pathname: string, spaceName: (slug: string) => string | undefined): Crumb[] {
  const seg = pathname.split('/').filter(Boolean).map(decode);
  const today = { label: tx.shell.today, to: routes.home() };
  const library = { label: tx.shell.library, to: routes.library() };
  if (seg.length === 0) return [{ label: tx.shell.today }];
  switch (seg[0]) {
    case 'activity':
      return [today, { label: tx.shell.activity }];
    case 'c':
      return [today, { label: tx.shell.conversation }];
    case 'library':
      return [{ label: tx.shell.library }];
    case 'search':
      return [{ label: tx.shell.search }];
    case 'account':
      return [{ label: tx.shell.account }];
    case 'export':
      return [{ label: tx.shell.export }];
    case 'proposals':
      return seg.length > 1 ? [today, { label: tx.shell.proposals, to: routes.proposals() }, { label: tx.shell.proposal }] : [today, { label: tx.shell.proposals }];
    case 'people': {
      const people = { label: tx.shell.people, to: routes.people() };
      if (seg.length === 1) return [{ label: tx.shell.people }];
      if (seg.length === 2) return [people, { label: seg[1]! }];
      return [people, { label: seg[1]!, to: routes.person(seg[1]!) }, { label: tx.shell.conversations }];
    }
    case 'manage': {
      const manage = { label: tx.shell.manage, to: routes.manage.home() };
      if (seg.length === 1) return [{ label: tx.shell.manage }];
      if (seg[1] === 'agents') return [manage, { label: tx.shell.people, to: routes.people() }, { label: seg[2] ?? '' }];
      if (seg[1] === 'spaces' && seg[2] === 'new') return [manage, { label: tx.shell.tasks.newSpace.name }];
      return [manage, { label: MANAGE_TASKS[seg[1]!] ?? seg[1]! }];
    }
    case 's': {
      const name = spaceName(seg[1] ?? '');
      const space = name ? [{ label: name, to: routes.space(seg[1]!) }] : [];
      if (seg.length === 2) return [library, ...(name ? [{ label: name }] : [])];
      const kind = seg[2]!;
      if (kind === 'd' || kind === 'edit' || kind === 'history') {
        const path = seg.slice(3).join('/');
        const file = seg[seg.length - 1] ?? '';
        const doc = { label: file, to: kind === 'd' ? undefined : routes.doc(seg[1]!, path) };
        if (kind === 'd') return [library, ...space, doc];
        return [library, ...space, doc, { label: kind === 'edit' ? tx.shell.edit : tx.shell.history }];
      }
      return [library, ...space, { label: SPACE_TABS[kind] ?? kind }];
    }
  }
  return [];
}

/** The tab roots on a phone: no back button there. */
const ROOTS = new Set(['/', '/library', '/people', '/search']);

/**
 * TopBar (`.topbar`): the breadcrumb of names on desktop; on a phone a back button and one short title, and the avatar
 * (account) menu at the right. A screen may replace crumbs, title and actions with useTopBar.
 */
export function TopBar({ principal, phone }: { principal: SessionPrincipal; phone: boolean }) {
  const own = useContext(StateCtx);
  const { pathname } = useLocation();
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const names = new Map((spaces.data?.spaces ?? []).map((s) => [s.slug, s.name]));
  const crumbs = own?.crumbs ?? deriveCrumbs(pathname, (slug) => names.get(slug));
  const last = crumbs[crumbs.length - 1];
  const title = own?.title ?? last?.label ?? '';
  const parent = [...crumbs.slice(0, -1)].reverse().find((c) => c.to)?.to;
  const back = own?.back !== undefined ? own.back : ROOTS.has(pathname) ? null : (parent ?? null);
  return (
    <header className="topbar">
      {phone && back && (typeof back === 'function' ? <IconButton icon="left" label={tx.shell.back} onClick={back} /> : <IconLink to={back} icon="left" label={tx.shell.back} />)}
      {phone ? (
        <div className="ptitle">
          {pathname === '/' && <span className="mark" aria-hidden="true" />}
          <span className="t1">{title}</span>
        </div>
      ) : (
        <nav className="crumbs" aria-label={tx.shell.breadcrumb}>
          <ol>
            {crumbs.map((c, i) => {
              const isLast = i === crumbs.length - 1;
              return (
                <li key={i} className={isLast ? 'last' : undefined}>
                  {isLast || !c.to ? (
                    <span title={c.label} aria-current={isLast ? 'page' : undefined}>
                      {c.label}
                    </span>
                  ) : (
                    <Link to={c.to}>{c.label}</Link>
                  )}
                  {!isLast && <Icon name="right" size="sm" />}
                </li>
              );
            })}
          </ol>
        </nav>
      )}
      <div className="actions">
        {own?.actions}
        {phone && <AccountMenu principal={principal} compact />}
      </div>
    </header>
  );
}
