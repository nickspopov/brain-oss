// A file document on Read (design media.md, UI): what its pinned revision's bytes are, from `doc_media` and only from
// it (the stored `mime` is never trusted for showing): image/SVG in the page with a lightbox, video with controls,
// static HTML in a new tab under a banner (/view), scripted HTML and PDF as downloads. A download is always offered.
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, inlineUrl, rawUrl } from '../../api/client';
import type { DocInfo, MediaInfo } from '../../api/types';
import { tx } from '../../i18n';
import { baseName, formatSize } from '../../lib/format';
import { routes } from '../../lib/routes';
import { Icon } from '../../ui/Icon';

const t = tx.media;

export function useFileMedia(space: string, id: string, rev: number | undefined, enabled = true) {
  // Under 'read' + space: a write in the space refetches it with the rest of Read (lib/edit invalidateSpace).
  return useQuery({ queryKey: ['read', space, id, rev ?? 'head', 'media'], queryFn: () => api.media(id, rev), retry: false, enabled });
}

export function FileView({ space, doc, rev }: { space: string; doc: DocInfo; rev: number }) {
  const media = useFileMedia(space, doc.id, rev);
  const name = doc.title || baseName(doc.path);
  const download = (
    <a className="btn" href={rawUrl(doc.id, rev)} download>
      <Icon name="arrow" size="sm" />
      {tx.common.download}
    </a>
  );
  // Until classified, or without a classification (older server, failure), the file is what it was before: the
  // footer's download only.
  if (!media.isSuccess) {
    return (
      <div className="file-card">
        <Icon name="doc" />
        <p>{tx.doc.attachment(doc.mime, formatSize(doc.size))}</p>
      </div>
    );
  }
  const m = media.data;
  const facts = t.facts(m.mime, formatSize(m.size), m.width, m.height);
  return (
    <div className="file-view">
      <Preview media={m} name={name} />
      <div className="file-card">
        <Icon name="doc" />
        <p>
          {facts}
          {m.class === 'html_active' ? ` · ${t.scripts}` : m.class === 'none' ? ` · ${t.noPreview}` : m.class === 'pdf' && !m.inline ? ` · ${t.pdfDownload}` : ''}
        </p>
        {(m.class === 'html' || m.class === 'pdf') && m.inline && (
          <a className="btn" href={m.class === 'html' ? routes.view(m.doc_id, m.rev) : inlineUrl(m.doc_id, m.rev)} target="_blank" rel="noopener noreferrer">
            {t.openInTab}
          </a>
        )}
        {download}
      </div>
    </div>
  );
}

function Preview({ media: m, name }: { media: MediaInfo; name: string }) {
  const [failed, setFailed] = useState(false);
  if (!m.inline || failed) return failed ? <p className="dim">{t.previewFailed}</p> : null;
  const src = inlineUrl(m.doc_id, m.rev);
  if (m.class === 'image' || m.class === 'svg') return <Lightbox src={src} name={name} width={m.width} height={m.height} onError={() => setFailed(true)} />;
  if (m.class === 'video') {
    return (
      <video className="media-video" controls preload="metadata" src={src} onError={() => setFailed(true)}>
        {name}
      </video>
    );
  }
  return null;
}

/** The image in the page; a click opens it whole in a modal `<dialog>` (Esc or the backdrop closes, focus returns). */
function Lightbox({ src, name, width, height, onError }: { src: string; name: string; width?: number | undefined; height?: number | undefined; onError: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={opener} type="button" className="media-zoom" aria-label={t.enlarge(name)} onClick={() => dialog.current?.showModal()}>
        <img loading="lazy" src={src} alt={name} width={width} height={height} onError={onError} />
      </button>
      <dialog
        ref={dialog}
        className="lightbox"
        aria-label={name}
        // A click on the backdrop lands on the dialog itself; one on the image does not.
        onClick={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
        onClose={() => opener.current?.focus()}
      >
        <img src={src} alt={name} />
        <form method="dialog">
          <button type="submit" className="btn quiet" aria-label={tx.common.close}>
            <Icon name="x" size="sm" />
          </button>
        </form>
      </dialog>
    </>
  );
}
