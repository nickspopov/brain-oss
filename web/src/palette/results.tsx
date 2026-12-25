// The palette's result model (spec §4 Palette, §9.3.8): one list of groups — Documents, Conversations, People agents
// and spaces, Actions — from `jump` for a query and from recents for an empty one. Shared by the ⌘K overlay and the
// Search tab. Document rows show only title, place, age and snippet (the compact preview, round 4); nothing links into a
// space where the caller is only a Guest (message-only), whatever the server returns.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../api/client';
import { catalog, jump, type JumpDoc, type JumpOut } from '../api/manage';
import { conversations, recents } from '../api/today';
import type { SessionPrincipal, SpaceInfo } from '../api/types';
import { tx } from '../i18n';
import { useDisplayOf, useSpaceNames, type DisplayOf } from '../lib/names';
import { shortDate } from '../lib/time';
import { plainSnippet } from '../lib/plaintext';
import { routes } from '../lib/routes';
import { Avatar } from '../ui/Avatar';
import { cx } from '../ui/cx';
import { Icon, type IconName } from '../ui/Icon';
import { Highlight } from '../ui/Picker';

const t = tx.manage.palette;

export interface Row {
  key: string;
  to: string;
  title: string;
  meta?: string;
  age?: string;
  ageTitle?: string;
  snippet?: string;
  icon?: IconName;
  lead?: ReactNode;
}
export interface Group {
  id: 'docs' | 'conversations' | 'who' | 'actions';
  label: string;
  rows: Row[];
}

/** \"now\", \"12 min\", \"3 h\", \"4 d\", else \"24 Nov\". */
export function ageOf(at: string | number, now = Date.now()): string {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (Number.isNaN(ms)) return '';
  const d = Math.max(0, now - ms);
  if (d < 60_000) return t.age.now;
  if (d < 3_600_000) return t.age.min(Math.floor(d / 60_000));
  if (d < 86_400_000) return t.age.h(Math.floor(d / 3_600_000));
  if (d < 7 * 86_400_000) return t.age.d(Math.floor(d / 86_400_000));
  return shortDate(ms, now);
}

/** The folders of a path as \"a / b / c\" (the file name is the title). */
function folderOf(path: string): string {
  const parts = path.split('/');
  return parts.slice(0, -1).join(' / ');
}

/** Spaces where the caller is only a Guest: no link goes there (spec §9.0.2g, the approved cut). */
export function guestSpaces(spaces: SpaceInfo[] | undefined): Set<string> {
  return new Set((spaces ?? []).filter((s) => s.role === 'guest').map((s) => s.slug));
}

interface Action {
  key: keyof typeof t.act;
  to: string;
  icon: IconName;
  /** The op the action needs (from `catalog.ops`); none = everyone. */
  op?: string;
  admin?: boolean;
}
const ACTIONS: Action[] = [
  { key: 'connect', to: routes.manage.connect(), icon: 'plus', op: 'admin_agent_connect', admin: true },
  { key: 'newSpace', to: routes.manage.newSpace(), icon: 'folder', op: 'admin_space_create', admin: true },
  { key: 'audit', to: routes.manage.audit(), icon: 'pulse', op: 'admin_audit_query', admin: true },
  { key: 'access', to: routes.manage.access(), icon: 'eye', op: 'admin_access_explain', admin: true },
  { key: 'manage', to: routes.manage.home(), icon: 'manage', op: 'admin_principal_list', admin: true },
  { key: 'inbox', to: routes.inbox(), icon: 'mail', op: 'handoff_inbox' },
  { key: 'activity', to: routes.activity(), icon: 'pulse', op: 'activity' },
  { key: 'library', to: routes.library(), icon: 'library' },
  { key: 'people', to: routes.people(), icon: 'people' },
  { key: 'exportAll', to: routes.exportSpace(), icon: 'tray', op: 'export' },
  { key: 'account', to: routes.account(), icon: 'key' },
];

/** Actions are client-side constants filtered by `catalog.ops` (without catalog: by the admin capability). */
export function actionRows(query: string, ops: Set<string> | null, isAdmin: boolean): Row[] {
  const q = query.trim().toLowerCase();
  return ACTIONS.filter((a) => (a.op && ops ? ops.has(a.op) : !a.admin || isAdmin))
    .filter((a) => !q || t.act[a.key].toLowerCase().includes(q))
    .map((a) => ({ key: `act:${a.key}`, to: a.to, title: t.act[a.key], icon: a.icon }));
}

/** A subject without its "Re: " (a conversation is named once). */
export const subjectOf = (title: string): string => title.replace(/^(?:Re:\s*)+/i, '');

/** Rows of a `jump` answer, Guest spaces dropped. A message found by its text is its conversation's row, never a second one. */
export function jumpGroups(out: JumpOut, spaceName: (slug: string) => string, display: DisplayOf, guest: Set<string>, now = Date.now()): Group[] {
  const listed = new Set(out.conversations.map((c) => c.thread_id));
  const mail = new Map<string, JumpDoc>();
  const docs: Row[] = out.docs
    .filter((d) => {
      if (guest.has(d.space)) return false;
      const thread = d.thread_id ?? (listed.has(d.id) ? d.id : undefined);
      if (thread !== undefined && !mail.has(thread)) mail.set(thread, d);
      return thread === undefined;
    })
    .map((d) => {
      const folder = folderOf(d.path);
      return {
        key: `doc:${d.id}`,
        to: routes.doc(d.space, d.path),
        title: d.title || d.path.split('/').pop() || d.path,
        meta: folder ? `${spaceName(d.space)} · ${folder}` : spaceName(d.space),
        age: ageOf(d.updated_at, now),
        ageTitle: d.updated_at,
        ...(d.snippet ? { snippet: plainSnippet(d.snippet, [], d.title).text } : {}),
        icon: 'doc' as const,
      };
    });
  const convRow = (thread: string, title: string, meta: string): Row => {
    const m = mail.get(thread);
    return { key: `conv:${thread}`, to: routes.thread(thread), title, meta, ...(m?.snippet ? { snippet: plainSnippet(m.snippet, [], title).text } : {}), icon: 'mail' as const };
  };
  const convs: Row[] = [
    ...out.conversations.filter((c) => !guest.has(c.space)).map((c) => convRow(c.thread_id, c.title, `${t.between(display(c.participants[0]), display(c.participants[1]))} · ${spaceName(c.space)}`)),
    ...[...mail].filter(([thread]) => !listed.has(thread)).map(([thread, d]) => convRow(thread, subjectOf(d.title), spaceName(d.space))),
  ];
  const who: Row[] = [
    ...out.people.map((p) => ({
      key: `p:${p.name}`,
      to: routes.person(p.name),
      title: p.display_name || p.name,
      meta: [p.kind === 'human' ? t.person : p.kind === 'agent' ? t.agent : null, p.external ? t.outside : null, p.disabled ? t.disabled : null, p.name].filter(Boolean).join(' · '),
      lead: <Avatar id={p.name} name={p.display_name || p.name} size="s" person={p.kind === 'human'} ext={p.external} off={p.disabled} />,
    })),
    ...out.spaces
      .filter((s) => !guest.has(s.slug))
      .map((s) => ({ key: `s:${s.slug}`, to: routes.space(s.slug), title: s.name === s.slug ? spaceName(s.slug) : s.name, meta: [s.kind === 'home' ? t.home : t.space, s.archived ? t.archived : null, s.slug].filter(Boolean).join(' · '), icon: (s.kind === 'home' ? 'home' : 'folder') as IconName })),
  ];
  return [
    { id: 'docs' as const, label: t.docs, rows: docs },
    { id: 'conversations' as const, label: t.conversations, rows: convs },
    { id: 'who' as const, label: t.who, rows: who },
  ].filter((g) => g.rows.length > 0);
}

/** A value that settles `ms` after its last change (the palette searches as you type). */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** Empty query: what you read (recents, contract 1.21) or, before that, what changed lately; recent conversations. */
interface RecentDoc {
  key: string;
  to: string;
  title: string;
  age: string;
  space: string;
  path: string;
}
async function recentDocs(): Promise<{ label: string; rows: RecentDoc[] }> {
  try {
    const r = await recents({ limit: 5 });
    return { label: t.recentDocs, rows: r.items.map((i) => ({ key: `doc:${i.doc.id}`, to: routes.doc(i.doc.space, i.doc.path), title: i.doc.title, age: ageOf(i.read_at), space: i.doc.space, path: i.doc.path })) };
  } catch {
    const a = await api.activity({ limit: 30 });
    const seen = new Set<string>();
    const rows: RecentDoc[] = [];
    for (const it of a.items) {
      if (seen.has(it.doc.id) || rows.length >= 5) continue;
      seen.add(it.doc.id);
      rows.push({ key: `doc:${it.doc.id}`, to: routes.doc(it.doc.space, it.doc.path), title: it.doc.title || it.doc.path, age: ageOf(it.created_at), space: it.doc.space, path: it.doc.path });
    }
    return { label: t.changedDocs, rows };
  }
}

/** The groups for `query` (debounced by the caller); `pending` while the first answer is on its way. */
export function usePaletteGroups(query: string, principal: SessionPrincipal): { groups: Group[]; found?: JumpOut; pending: boolean; failed: boolean } {
  const q = query.trim();
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const cat = useQuery({ queryKey: ['catalog'], queryFn: catalog, retry: false, staleTime: Infinity });
  const found = useQuery({ queryKey: ['jump', q], queryFn: () => jump({ query: q }), enabled: q !== '', retry: false, staleTime: 30_000 });
  const recent = useQuery({ queryKey: ['palette', 'recent-docs'], queryFn: recentDocs, enabled: q === '', retry: false, staleTime: 30_000 });
  const convs = useQuery({ queryKey: ['palette', 'recent-conversations'], queryFn: () => conversations({ limit: 3 }), enabled: q === '', retry: false, staleTime: 30_000 });
  const spaceName = useSpaceNames();
  const display = useDisplayOf();
  const guest = guestSpaces(spaces.data?.spaces);
  const ops = cat.data ? new Set(cat.data.ops.map((o) => o.name)) : null;
  // An empty query shows the first few actions; a query filters all of them.
  const actions = actionRows(q, ops, principal.admin).slice(0, q === '' ? 4 : undefined);
  const actionGroup: Group[] = actions.length ? [{ id: 'actions', label: t.actions, rows: actions }] : [];
  if (q !== '') {
    const groups = found.data ? jumpGroups(found.data, spaceName, display, guest) : [];
    return { groups: [...groups, ...actionGroup], found: found.data, pending: found.isPending, failed: found.isError };
  }
  const docs: Row[] = (recent.data?.rows ?? [])
    .filter((r) => !guest.has(r.space))
    .map((r) => {
      const folder = folderOf(r.path);
      return { key: r.key, to: r.to, title: r.title, age: r.age, meta: folder ? `${spaceName(r.space)} · ${folder}` : spaceName(r.space), icon: 'doc' as const };
    });
  const conv: Row[] = (convs.data?.threads ?? [])
    .filter((c) => !guest.has(c.space))
    .slice(0, 3)
    .map((c) => ({ key: `conv:${c.thread_id}`, to: routes.thread(c.thread_id), title: c.title, meta: `${t.between(display(c.participants[0]), display(c.participants[1]))} · ${spaceName(c.space)}`, age: ageOf(c.last_at), icon: 'mail' as const }));
  return {
    groups: [
      ...(docs.length ? [{ id: 'docs' as const, label: recent.data?.label ?? t.recentDocs, rows: docs }] : []),
      ...(conv.length ? [{ id: 'conversations' as const, label: t.recentConversations, rows: conv }] : []),
      ...actionGroup,
    ],
    pending: recent.isPending,
    failed: false,
  };
}

/** The groups as listbox options; `active` is the flat index of the selected row. */
export function ResultList({ id, groups, query, active, onPick, onHover }: { id: string; groups: Group[]; query: string; active: number; onPick?: () => void; onHover?: (i: number) => void }) {
  let i = -1;
  return (
    <div id={id} role="listbox" aria-label={t.results} className="pal-list" data-scroll>
      {groups.map((g) => (
        <div key={g.id} role="group" aria-label={g.label}>
          <div className="grp-h" aria-hidden="true">
            {g.label}
          </div>
          {g.rows.map((r) => {
            i += 1;
            const n = i;
            return (
              <Link
                key={r.key}
                id={`${id}-o${n}`}
                role="option"
                aria-selected={n === active}
                to={r.to}
                className={cx('res', n === active && 'sel')}
                onClick={onPick}
                onMouseMove={() => onHover?.(n)}
                tabIndex={-1}
              >
                {r.lead ?? (r.icon ? <Icon name={r.icon} /> : null)}
                <span className="b">
                  <span className="ti t1" title={r.title}>
                    <Highlight text={r.title} q={query.trim()} />
                  </span>
                  {r.meta && (
                    <span className="me t1" title={r.meta}>
                      {r.meta}
                    </span>
                  )}
                  {r.snippet && (
                    <span className="sn t1" title={r.snippet}>
                      {r.snippet}
                    </span>
                  )}
                </span>
                {r.age && (
                  <span className="ag" title={r.ageTitle}>
                    {r.age}
                  </span>
                )}
              </Link>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** Flat rows in display order (keys move through them). */
export const flat = (groups: Group[]): Row[] => groups.flatMap((g) => g.rows);
