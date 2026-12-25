// Names in prose (0.5.1): a principal is named by its display name — “Coder wrote in …”, not “team-coder wrote in …” —
// with the handle as secondary text (the tooltip). One formatter for every screen: `displayOf` over a directory the
// viewer was given, `useDisplayOf` for the screens that have none of their own (Today), `PersonName` in sentences.
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { admin, api } from '../api/client';
import { tx } from '../i18n';
import { useSession } from '../session';

export interface Named {
  name: string;
  display_name?: string | null;
}
/** Handle → the name to show in prose (the handle itself when no display name is known). */
export type DisplayOf = (handle: string) => string;

/** The display name of a handle from a directory (People list, principal list, recipients); unknown → the handle. */
export function displayOf(directory: Iterable<Named> | undefined): DisplayOf {
  const m = new Map<string, string>();
  for (const p of directory ?? []) if (p.display_name) m.set(p.name, p.display_name);
  return (handle) => m.get(handle) ?? handle;
}

/**
 * Display names the viewer may see: admins from `admin_principal_list` (under the Library's key, the same call and
 * answer as its agent homes), everyone else from `handoff_recipients` (whom they can message). While loading, or when
 * the call fails, names stay handles.
 */
export function useDisplayOf(): DisplayOf {
  const dir = useDirectory();
  return useMemo(() => displayOf(dir), [dir]);
}

/** Avatar props of a handle, so a principal looks the same on every screen; `kind` and `external` where the row carries them. */
export function useAvatarOf() {
  const dir = useDirectory();
  const me = useSession().data;
  return useMemo(() => {
    const by = new Map((dir ?? []).map((p) => [p.name, p]));
    return (handle: string, kind?: string, external?: boolean) => {
      const p = by.get(handle);
      return { id: handle, name: p?.display_name || handle, person: (p?.kind ?? kind ?? (handle === me?.name ? me.kind : undefined)) === 'human', ext: !!p?.external || !!external, off: !!p?.disabled };
    };
  }, [dir, me]);
}

interface DirectoryEntry extends Named {
  kind?: string;
  external?: unknown;
  disabled?: boolean;
}

function useDirectory(): DirectoryEntry[] | undefined {
  const session = useSession().data;
  const isAdmin = session?.admin === true;
  const principals = useQuery({
    queryKey: ['library', 'homes'],
    queryFn: async () => (await admin.principalList(true)).principals,
    enabled: !!session && isAdmin,
    retry: false,
    staleTime: 60_000,
  });
  const recipients = useQuery({
    queryKey: ['names', 'recipients'],
    queryFn: async () => (await api.handoffRecipients()).recipients,
    enabled: !!session && !isAdmin,
    retry: false,
    staleTime: 60_000,
  });
  return isAdmin ? principals.data : recipients.data;
}

/** A name in a sentence: the display name in bold, the handle as its tooltip when the two differ. */
export function PersonName({ handle, display }: { handle: string; display: string }) {
  return <b title={display !== handle ? handle : undefined}>{display}</b>;
}

/** A space's name; an agent home that still carries its slug as name is "Archivist’s home". */
export const spaceNameOf = (s: { slug: string; name: string }, owner: string | undefined): string => (owner && (!s.name || s.name === s.slug) ? tx.library.list.homeOf(owner) : s.name || s.slug);

/** Space slug → name, from `spaces` (the slug while it loads or for a space not listed). */
export function useSpaceNames(): (slug: string) => string {
  const q = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const display = useDisplayOf();
  return useMemo(() => {
    const m = new Map((q.data?.spaces ?? []).map((s) => [s.slug, spaceNameOf(s, s.home_of && display(s.home_of))]));
    return (slug: string) => m.get(slug) ?? slug;
  }, [q.data, display]);
}
