import { Link, useLocation } from 'react-router';
import type { SessionPrincipal } from '../api/types';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { placeOf } from './Sidebar';
import { WaitingCount } from './WaitingCount';
import type { Waiting } from './useWaiting';

/** Phone tab bar (≤ 720 px): Today (count) · Library · People & agents · Search. Inbox, Manage and Account are in the avatar menu. */
export function TabBar({ principal, waiting }: { principal: SessionPrincipal; waiting: Waiting }) {
  const { pathname } = useLocation();
  const place = placeOf(pathname);
  const tabs: { key: ReturnType<typeof placeOf>; to: string; icon: IconName; label: string }[] = [
    { key: 'today', to: routes.home(), icon: 'today', label: tx.shell.today },
    { key: 'library', to: routes.library(), icon: 'library', label: tx.shell.library },
    ...(principal.admin ? [{ key: 'people' as const, to: routes.people(), icon: 'people' as const, label: tx.shell.people }] : []),
    { key: 'search', to: routes.search(), icon: 'search', label: tx.shell.search },
  ];
  return (
    <nav className="tabbar" aria-label={tx.shell.tabs}>
      {tabs.map((t) => (
        <Link key={t.to} to={t.to} className={cx('tab', place === t.key && 'on')} aria-current={place === t.key ? 'page' : undefined}>
          <Icon name={t.icon} />
          {t.label}
          {t.key === 'today' && <WaitingCount waiting={waiting} />}
        </Link>
      ))}
    </nav>
  );
}
