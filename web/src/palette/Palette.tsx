// The ⌘K palette (spec §2.1, §2.3 keys, §4 Palette, §7): an overlay on any screen — ⌘K / Ctrl-K or `/` (outside a text
// field) or the sidebar's Find. Query line · groups (Documents, Conversations, People agents and spaces, Actions) ·
// key hints. Empty query = recents; no results = one sentence and \"Search document text\" (the Search tab, `search`).
// Results come from `jump` (W5), actions are client constants filtered by `catalog`. On a phone the Search tab is the
// same list as a full screen (pages/SearchPage.tsx).
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import type { SessionPrincipal } from '../api/types';
import { tx } from '../i18n';
import { routes } from '../lib/routes';
import { Icon } from '../ui/Icon';
import { flat, ResultList, useDebounced, usePaletteGroups } from './results';
import './palette.css';

const t = tx.manage.palette;
const OPEN_EVENT = 'brain:palette';

/** Opens the palette from anywhere (the sidebar's Find). */
export function openPalette(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

const Ctx = createContext<{ open: () => void } | null>(null);
export const usePalette = () => useContext(Ctx);

const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/**
 * Holds the palette for the signed-in shell (App renders it around AppShell). The keys are taken in the capture phase,
 * so ⌘K and `/` open the palette instead of the shell's older jump to /search.
 */
export function PaletteHost({ principal, children }: { principal: SessionPrincipal; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const back = useRef<HTMLElement | null>(null);
  const show = useCallback(() => {
    back.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    back.current?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const k = (e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey) && !e.altKey;
      const slash = e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing(e.target);
      if (!k && !slash) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (k && open) close();
      else show();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener(OPEN_EVENT, show);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener(OPEN_EVENT, show);
    };
  }, [open, show, close]);
  const ctx = useMemo(() => ({ open: show }), [show]);
  return (
    <Ctx.Provider value={ctx}>
      {children}
      {open && <Palette principal={principal} onClose={close} />}
    </Ctx.Provider>
  );
}

/** The overlay: a modal dialog with a combobox and a listbox of results. */
export function Palette({ principal, onClose }: { principal: SessionPrincipal; onClose: () => void }) {
  const id = useId();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [query, setQuery] = useState('');
  const q = useDebounced(query, 150);
  const { groups, pending, failed } = usePaletteGroups(q, principal);
  const rows = flat(groups);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const first = useRef(pathname);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => setActive(0), [q]);
  // Leaving the screen (a result opened) closes the palette.
  useEffect(() => {
    if (pathname !== first.current) onClose();
  }, [pathname, onClose]);
  const sel = Math.min(active, Math.max(rows.length - 1, 0));
  useEffect(() => {
    document.getElementById(`${id}-list-o${sel}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [id, sel]);
  const searchText = routes.search(query.trim() || undefined);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(Math.min(sel + 1, rows.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(Math.max(sel - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const r = rows[sel];
      if (r && !(pending && q !== query)) navigate(r.to);
      else if (query.trim()) navigate(searchText);
      onClose();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };
  const empty = q.trim() !== '' && !pending && rows.filter((r) => !r.key.startsWith('act:')).length === 0;
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={t.label}>
        <div className="q">
          <Icon name="search" size="lg" />
          <input
            ref={input}
            role="combobox"
            aria-label={t.query}
            aria-expanded={rows.length > 0}
            aria-controls={rows.length > 0 ? `${id}-list` : undefined}
            aria-autocomplete="list"
            aria-activedescendant={rows.length ? `${id}-list-o${sel}` : undefined}
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            placeholder={t.placeholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
          <span className="kbd" aria-hidden="true">
            esc
          </span>
        </div>
        {pending && q.trim() !== '' && rows.length === 0 && (
          <p className="pal-note" role="status">
            {t.loading}
          </p>
        )}
        {q.trim() === '' && !pending && rows.length === 0 && <p className="pal-note">{t.emptyHint}</p>}
        {(empty || failed) && (
          <p className="pal-note" role="status">
            {t.nothing(q.trim())}{' '}
            <Link className="link" to={searchText} onClick={onClose}>
              {t.searchText}
            </Link>
          </p>
        )}
        {rows.length > 0 && <ResultList id={`${id}-list`} groups={groups} query={q} active={sel} onPick={onClose} onHover={setActive} />}
        <div className="foot">
          <span>
            <b>↑↓</b> {t.keys.move}
          </span>
          <span>
            <b>↵</b> {t.keys.open}
          </span>
          <span>
            <b>esc</b> {t.keys.close}
          </span>
          <Link className="right" to={searchText} onClick={onClose}>
            {query.trim() ? t.searchTextFor(query.trim()) : t.searchText}
          </Link>
        </div>
      </div>
    </div>
  );
}
