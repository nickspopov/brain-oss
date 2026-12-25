// The space tree (`list`), as TreeRows (spec §4 TreeRow): folders expand one at a time, a level is loaded on demand,
// long folders are read to the end by cursor. Only what the caller sees (the server filters).
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState, type CSSProperties } from 'react';
import { NavLink } from 'react-router';
import { api } from '../api/client';
import type { ListEntry } from '../api/types';
import { baseName } from '../lib/format';
import { useDisplayOf } from '../lib/names';
import { routes } from '../lib/routes';
import { tx } from '../i18n';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { errorText, InlineError } from '../ui/InlineError';
import { Path } from '../ui/Path';
import { Skeleton } from '../ui/Skeleton';
import { shortWhen, isoTitle } from '../pages/library/time';

interface TreeProps {
  space: string;
  /** Path of the open document: the folders on the way to it are expanded. */
  activePath?: string | undefined;
  onNavigate?: () => void;
  /** Accessible name of the tree (default: "Tree of <space>"). */
  label?: string;
  /** Shows this folder only, its messages included (a mail folder has nothing else). */
  root?: string | undefined;
}

export function Tree({ space, activePath, onNavigate, label, root }: TreeProps) {
  return (
    <ul role="tree" aria-label={label ?? tx.tree.label(space)} className="card tree">
      <TreeLevel space={space} root={root} path={root} activePath={activePath} onNavigate={onNavigate} level={0} />
    </ul>
  );
}

/** Indent of a nested row: one step per level (tokens only). */
const indent = (level: number): CSSProperties | undefined => (level > 0 ? { paddingLeft: `calc(var(--s3) + ${level} * var(--s6))` } : undefined);

function TreeLevel({ space, root, path, activePath, onNavigate, level }: TreeProps & { path?: string | undefined; level: number }) {
  const display = useDisplayOf();
  const q = useInfiniteQuery({
    queryKey: ['list', space, path ?? '', root !== undefined],
    queryFn: ({ pageParam }) => api.list({ space, ...(path ? { path } : {}), ...(pageParam ? { cursor: pageParam } : {}), include_messages: root !== undefined, limit: 200 }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor,
  });
  if (q.isPending) {
    return (
      <li role="none">
        <Skeleton rows={level === 0 ? 3 : 1} label={tx.common.loading} />
      </li>
    );
  }
  if (q.isError) {
    return (
      <li role="none" className="more-row">
        <InlineError message={errorText(q.error)} onRetry={() => void q.refetch()} />
      </li>
    );
  }
  const entries = q.data.pages.flatMap((p) => p.entries);
  const shown = (p: string) => (level > 0 || root ? baseName(p) : p);
  if (entries.length === 0 && level === 0) {
    return (
      <li role="none" className="empty-row">
        {tx.library.space.empty}
      </li>
    );
  }
  return (
    <>
      {entries.map((e) =>
        e.type === 'folder' ? (
          <Folder key={`f:${e.path}`} space={space} root={root} entry={e} activePath={activePath} onNavigate={onNavigate} level={level} />
        ) : (
          <li key={`d:${e.id}`} role="treeitem" aria-selected={activePath === e.path}>
            <NavLink to={routes.doc(space, e.path)} onClick={onNavigate} className="tr" style={indent(level)} title={e.title || e.path}>
              <Icon name="doc" />
              <span className="ti t1">{e.title || baseName(e.path)}</span>
              {/* The path is part of the link's name on every width; the visible one leaves the row below 1100 px. */}
              <span className="sr-only">{shown(e.path)}</span>
              <span aria-hidden="true" style={{ display: 'contents' }}>
                <Path path={shown(e.path)} copy={false} />
              </span>
              <span className="me" title={isoTitle(e.updated_at)}>
                {tx.library.space.byWhen(display(e.author.name), shortWhen(e.updated_at))}
              </span>
            </NavLink>
          </li>
        ),
      )}
      {q.hasNextPage && (
        <li role="none" className="more-row" style={indent(level)}>
          <Button variant="quiet" onClick={() => void q.fetchNextPage()} busy={q.isFetchingNextPage}>
            {tx.tree.more}
          </Button>
        </li>
      )}
    </>
  );
}

function Folder({ space, root, entry, activePath, onNavigate, level }: Omit<TreeProps, 'space'> & { space: string; entry: Extract<ListEntry, { type: 'folder' }>; level: number }) {
  const onPath = activePath !== undefined && activePath.toLowerCase().startsWith(`${entry.path.toLowerCase()}/`);
  const [expanded, setOpen] = useState(onPath);
  // Navigating to a document inside a folder expands it; it can be collapsed manually afterwards.
  useEffect(() => {
    if (onPath) setOpen(true);
  }, [onPath, activePath]);
  return (
    <li role="treeitem" aria-expanded={expanded} aria-selected={false}>
      <button type="button" className="tr dir" style={indent(level)} onClick={() => setOpen(!expanded)}>
        <span className="chev">
          <Icon name="right" size="sm" />
        </span>
        <span className="ti t1" title={entry.path}>
          {baseName(entry.path)}
        </span>
        <span className="n">{tx.library.space.folderDocs(entry.children)}</span>
      </button>
      {expanded && (
        <ul role="group">
          <TreeLevel space={space} root={root} path={entry.path} activePath={activePath} onNavigate={onNavigate} level={level + 1} />
        </ul>
      )}
    </li>
  );
}
