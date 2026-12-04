import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, NavLink, useLocation, useMatch, useNavigate } from 'react-router';
import { api } from '../api/client';
import { useHomes } from '../api/library';
import type { SessionPrincipal } from '../api/types';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { AccountMenu } from './AccountMenu';
import { cx } from './cx';
import { Icon } from './Icon';
import { WaitingCount } from './WaitingCount';
import type { Waiting } from './useWaiting';

/** Which top-level place a pathname belongs to (sidebar selection, tab bar). */
export function placeOf(pathname: string): 'today' | 'library' | 'people' | 'search' | 'inbox' | 'manage' | null {
  if (pathname === '/' || pathname.startsWith('/activity') || pathname.startsWith('/c/')) return 'today';
  if (pathname.startsWith('/library') || pathname.startsWith('/s/')) return 'library';
  if (pathname.startsWith('/people')) return 'people';
  if (pathname.startsWith('/search')) return 'search';
  if (pathname.startsWith('/inbox')) return 'inbox';
  if (pathname.startsWith('/manage')) return 'manage';
  return null;
}

/**
 * Sidebar (desktop and medium, 236 px): brand · Find (⌘K) · Today (waiting count) · Library · People & agents ·
 * spaces · footer: Inbox (all mail, the 0.4.1 list), Manage (admins) and the account. Until pins exist (`space_pin`, contract 1.21) the spaces section
 * lists every active space; Recently read appears with `recents`.
 */
export function Sidebar({ principal, waiting }: { principal: SessionPrincipal; waiting: Waiting }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const place = placeOf(pathname);
  const spaceMatch = useMatch('/s/:space/*');
  const current = spaceMatch?.params.space;
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const active = (spaces.data?.spaces ?? []).filter((s) => !s.archived);
  // Agent homes (W8, owner decision #3): one collapsed group at the end of the spaces, named by the same rule as
  // Library (api/library useHomes: admins from admin_principal_list.home_space, anyone else only their own home).
  const homes = useHomes(principal.admin, spaces.data?.spaces);
  const plain = active.filter((s) => !homes.has(s.slug));
  const homeSpaces = active.filter((s) => homes.has(s.slug)).sort((a, b) => homes.get(a.slug)!.name.localeCompare(homes.get(b.slug)!.name, tx.locale));
  const [homesOwn, setHomesOwn] = useState(false);
  const homesOpen = homesOwn || (current !== undefined && homes.has(current));
  const item = (sel: boolean) => cx('item', sel && 'sel');
  return (
    <>
      <Link to={routes.home()} className="brand">
        <span className="mark" aria-hidden="true" />
        {tx.shell.brand}
      </Link>
      <button type="button" className="find" onClick={() => navigate(routes.search())} title={`${tx.shell.find} (${tx.shell.findKeys})`}>
        <Icon name="search" />
        <span className="t1">{tx.shell.find}</span>
        <span className="kbd" aria-hidden="true">
          {tx.shell.findKeys}
        </span>
      </button>
      <nav className="nav" aria-label={tx.shell.places}>
        <NavLink to={routes.home()} end className={() => item(place === 'today')} aria-current={place === 'today' ? 'page' : undefined}>
          <Icon name="today" />
          <span className="lbl">{tx.shell.today}</span>
          <WaitingCount waiting={waiting} />
        </NavLink>
        <NavLink to={routes.library()} className={() => item(place === 'library')}>
          <Icon name="library" />
          <span className="lbl">{tx.shell.library}</span>
        </NavLink>
        {principal.admin && (
          <NavLink to={routes.people()} className={() => item(place === 'people')}>
            <Icon name="people" />
            <span className="lbl">{tx.shell.people}</span>
          </NavLink>
        )}
      </nav>
      <h2 className="sect">{tx.shell.spaces}</h2>
      <ul className="nav">
        {spaces.isError && <li className="item dim">{tx.errors.generic}</li>}
        {plain.map((s) => (
          <li key={s.slug}>
            <Link to={routes.space(s.slug)} className={item(s.slug === current)} aria-current={s.slug === current ? 'page' : undefined} title={s.name}>
              <span className="lead">
                <Icon name={s.kind === 'home' ? 'home' : 'folder'} size="sm" />
              </span>
              <span className="lbl">{s.name}</span>
            </Link>
          </li>
        ))}
        {homeSpaces.length > 0 && (
          <li>
            <button type="button" className="item" aria-expanded={homesOpen} onClick={() => setHomesOwn(!homesOpen)}>
              <span className="lead">
                <Icon name={homesOpen ? 'down' : 'right'} size="sm" />
              </span>
              <span className="lbl">{tx.library.list.homes}</span>
              <span className="meta">{homeSpaces.length}</span>
            </button>
            {homesOpen && (
              <ul className="nav" aria-label={tx.library.list.homes}>
                {homeSpaces.map((s) => (
                  <li key={s.slug}>
                    <Link to={routes.space(s.slug)} className={item(s.slug === current)} aria-current={s.slug === current ? 'page' : undefined} title={homes.get(s.slug)!.name}>
                      <span className="lead">
                        <Icon name="home" size="sm" />
                      </span>
                      <span className="lbl">{homes.get(s.slug)!.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </li>
        )}
        {spaces.data && active.length === 0 && <li className="item dim">{tx.shell.noSpaces}</li>}
        {spaces.data && (
          <li>
            <Link to={routes.library()} className="item">
              <span className="lead">
                <Icon name="right" size="sm" />
              </span>
              <span className="lbl">{tx.shell.allSpaces}</span>
              <span className="meta">{spaces.data.spaces.length}</span>
            </Link>
          </li>
        )}
        {principal.admin && (
          <li>
            <Link to={routes.manage.newSpace()} className="item">
              {/* The label carries the “+” (0.4.1 name, asserted by tests); no second plus icon. */}
              <span className="lbl">{tx.shell.newSpace}</span>
            </Link>
          </li>
        )}
      </ul>
      <div className="side-foot">
        <NavLink to={routes.inbox()} className={() => item(place === 'inbox')}>
          <Icon name="mail" />
          <span className="lbl">{tx.shell.inbox}</span>
        </NavLink>
        {principal.admin && (
          <NavLink to={routes.manage.home()} className={() => item(place === 'manage')}>
            <Icon name="manage" />
            <span className="lbl">{tx.shell.manage}</span>
          </NavLink>
        )}
        <AccountMenu principal={principal} />
      </div>
    </>
  );
}
