import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api } from '../api/client';
import type { SessionPrincipal } from '../api/types';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { loadTheme, nextTheme, saveTheme, type ThemeChoice } from '../lib/theme';
import { SESSION_KEY } from '../session';
import { Avatar } from './Avatar';
import { Menu, MENU_ITEM } from './Menu';

/**
 * The account menu: name, Account, Inbox and Manage (on a phone; Manage for admins), Theme, Log out. In the sidebar footer on desktop,
 * as the avatar at the top right on a phone; exactly one is rendered. No role badge.
 */
export function AccountMenu({ principal, compact = false }: { principal: SessionPrincipal; compact?: boolean }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [theme, setTheme] = useState<ThemeChoice>(loadTheme);
  const logout = async () => {
    try {
      await api.logout();
    } finally {
      qc.clear();
      qc.setQueryData(SESSION_KEY, null);
      navigate(routes.login());
    }
  };
  const toggleTheme = () => {
    const t = nextTheme(theme);
    saveTheme(t);
    setTheme(t);
  };
  return (
    <Menu
      label={tx.shell.accountMenu}
      named
      up={!compact}
      align={compact ? 'right' : 'left'}
      buttonClass={compact ? 'ib' : 'item'}
      button={
        <>
          <Avatar id={principal.name} name={principal.name} size={compact ? 'm' : 's'} person={principal.kind === 'human'} />
          <span className="sr-only">{tx.shell.accountMenu}: </span>
          {compact ? <span className="sr-only">{principal.name}</span> : <span className="lbl">{principal.name}</span>}
        </>
      }
    >
      {(close) => (
        <>
          <div className="menu-head t1">{principal.name}</div>
          <div className="menu-sep" />
          <Link role="menuitem" to={routes.account()} className={MENU_ITEM} onClick={close}>
            {tx.shell.account}
          </Link>
          {compact && (
            <Link role="menuitem" to={routes.inbox()} className={MENU_ITEM} onClick={close}>
              {tx.shell.inbox}
            </Link>
          )}
          {compact && principal.admin && (
            <Link role="menuitem" to={routes.manage.home()} className={MENU_ITEM} onClick={close}>
              {tx.shell.manage}
            </Link>
          )}
          <button role="menuitem" type="button" className={MENU_ITEM} onClick={toggleTheme}>
            {tx.shell.theme[theme]}
          </button>
          <button role="menuitem" type="button" className={MENU_ITEM} onClick={() => void logout()}>
            {tx.shell.logout}
          </button>
        </>
      )}
    </Menu>
  );
}
