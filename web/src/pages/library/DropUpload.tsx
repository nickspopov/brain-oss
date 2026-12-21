// Drag-and-drop upload on the open space (design media.md, UI): every dropped file goes to the folder shown, one after
// another, each with its own status. The size limit (`whoami.limits.max_file_bytes`) is shown and checked before a
// byte is sent. A path that exists is not replaced: the row offers UploadForm's revision-checked replace instead.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { WriteOut } from '../../api/types';
import { tx } from '../../i18n';
import { asConflict, invalidateSpace, joinPath, newRequestId } from '../../lib/edit';
import { formatSize } from '../../lib/format';
import { routes } from '../../lib/routes';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { errorText } from '../../ui/InlineError';
import { SectionHeader } from '../../ui/SectionHeader';

const t = tx.media;

type Status =
  | { s: 'waiting' | 'uploading' }
  | { s: 'done'; res: WriteOut }
  | { s: 'too_large' }
  | { s: 'exists'; rev: number }
  | { s: 'failed'; why: string };

interface Item {
  key: number;
  file: File;
  path: string;
  status: Status;
}

/** The size limit for one file, from `whoami` (null while unknown: the server still checks). */
export function useMaxFileBytes(): number | null {
  const q = useQuery({ queryKey: ['whoami'], queryFn: api.whoami, staleTime: 300_000, retry: false });
  return q.data?.limits?.max_file_bytes ?? null;
}

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

/** A container (`className`) that takes dropped files when `enabled`; otherwise just the container. */
export function DropUpload(props: { space: string; folder: string; where: string; className: string; enabled: boolean; children: ReactNode }) {
  if (!props.enabled) return <div className={props.className}>{props.children}</div>;
  return <DropZone {...props} />;
}

function DropZone({ space, folder, where, className, children }: { space: string; folder: string; where: string; className: string; children: ReactNode }) {
  const qc = useQueryClient();
  const limit = useMaxFileBytes();
  const [over, setOver] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const nextKey = useRef(0);
  // One upload at a time, in drop order.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const hint = t.dropHint(where, limit !== null ? formatSize(limit) : null);

  const set = (key: number, status: Status) => setItems((all) => all.map((it) => (it.key === key ? { ...it, status } : it)));
  const send = async (it: Item, expected_rev: number) => {
    if (limit !== null && it.file.size > limit) return set(it.key, { s: 'too_large' });
    set(it.key, { s: 'uploading' });
    try {
      const res = await api.upload({ space, path: it.path, file: it.file, expected_rev, message: tx.upload.message(it.file.name), request_id: newRequestId() });
      set(it.key, { s: 'done', res });
      await invalidateSpace(qc, space);
    } catch (err) {
      const c = asConflict(err);
      if (c?.current && (c.reason === 'already_exists' || c.reason === 'stale')) set(it.key, { s: 'exists', rev: c.current.rev });
      else set(it.key, { s: 'failed', why: errorText(err) });
    }
  };
  const enqueue = (it: Item, expected_rev: number) => {
    queue.current = queue.current.then(() => send(it, expected_rev));
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setOver(false);
    const added = Array.from(e.dataTransfer.files).map((file) => ({ key: nextKey.current++, file, path: joinPath(folder, file.name), status: { s: 'waiting' } as Status }));
    setItems((all) => [...all, ...added]);
    for (const it of added) enqueue(it, 0);
  };

  return (
    <div
      className={`${className} drop-zone${over ? ' over' : ''}`}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={onDrop}
    >
      {over && (
        <p className="drop-hint" aria-hidden="true">
          {hint}
        </p>
      )}
      {items.length > 0 && (
        <section aria-labelledby="drop-uploads-h" className="upload">
          <SectionHeader
            id="drop-uploads-h"
            label={t.uploads}
            more={
              <Button variant="quiet" onClick={() => setItems((all) => all.filter((i) => i.status.s === 'waiting' || i.status.s === 'uploading'))}>
                {tx.common.close}
              </Button>
            }
          />
          <Card as="ul" className="tree drop-list">
            {items.map((it) => (
              <li key={it.key} className="drop-row">
                <span className="mono">{it.path}</span>
                <span className="dim">{formatSize(it.file.size)}</span>
                <span role="status" className={it.status.s === 'failed' || it.status.s === 'too_large' ? 'warn-t' : 'dim'}>
                  <StatusText space={space} item={it} limit={limit} />
                </span>
                {it.status.s === 'exists' && <ReplaceButton rev={it.status.rev} onReplace={(rev) => enqueue(it, rev)} />}
              </li>
            ))}
          </Card>
          <p className="dim">{hint}</p>
        </section>
      )}
      {children}
    </div>
  );
}

function ReplaceButton({ rev, onReplace }: { rev: number; onReplace: (rev: number) => void }) {
  return <Button onClick={() => onReplace(rev)}>{tx.upload.replace(rev)}</Button>;
}

function StatusText({ space, item, limit }: { space: string; item: Item; limit: number | null }) {
  const st = item.status;
  switch (st.s) {
    case 'waiting':
      return <>{t.waiting}</>;
    case 'uploading':
      return <>{t.uploading}</>;
    case 'too_large':
      return <>{t.tooLarge(formatSize(limit ?? 0))}</>;
    case 'exists':
      return <>{t.exists(st.rev)}</>;
    case 'failed':
      return <>{t.failed(st.why)}</>;
    case 'done': {
      const doc = st.res.doc;
      if (st.res.status === 'proposed' || !doc) return <>{t.proposed}</>;
      return <Link to={routes.doc(space, doc.path)}>{st.res.unchanged ? t.unchanged : t.uploaded(doc.rev)}</Link>;
    }
  }
}
