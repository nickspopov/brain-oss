import { useEffect } from 'react';
import { Outlet, useNavigate } from 'react-router';
import type { SessionPrincipal } from '../api/types';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { OfflineBanner } from './OfflineBanner';
import { Sidebar } from './Sidebar';
import { TabBar } from './TabBar';
import { TopBar, TopBarProvider } from './TopBar';
import { PHONE_QUERY, useMedia } from './useMedia';
import { useWaiting } from './useWaiting';

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/**
 * AppShell (`.app`): Sidebar · main column (TopBar, offline banner, the page) · TabBar on a phone. The sidebar and the
 * tab bar are never both in the DOM (one account menu, one navigation). ⌘K / Ctrl-K and `/` open Find (the Search
 * screen until the palette, W10, takes the keys over).
 */
export function AppShell({ principal }: { principal: SessionPrincipal }) {
  const phone = useMedia(PHONE_QUERY);
  const waiting = useWaiting(principal.name);
  const navigate = useNavigate();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        navigate(routes.search());
      } else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing(e.target)) {
        e.preventDefault();
        navigate(routes.search());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);
  return (
    <TopBarProvider>
      <div className="app">
        {!phone && (
          <aside id="sidebar" className="sidebar" aria-label={tx.shell.navigation}>
            <Sidebar principal={principal} waiting={waiting} />
          </aside>
        )}
        <div className="main">
          <TopBar principal={principal} phone={phone} />
          <OfflineBanner />
          <main id="main" className="content">
            <Outlet />
          </main>
        </div>
        {phone && <TabBar principal={principal} waiting={waiting} />}
      </div>
    </TopBarProvider>
  );
}
