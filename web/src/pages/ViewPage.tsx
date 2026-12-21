// `/view/:id?rev=`: an uploaded static HTML file, opened from Read in a new tab (design media.md, UI). No Brain chrome:
// a fixed banner says what it is, under it the pinned revision's bytes in an `<iframe sandbox="">`. The bytes come
// with their own CSP `sandbox` from the server (opaque origin, no scripts, no forms); the empty sandbox attribute
// says the same on this side, and the UI's `default-src 'self'` keeps the frame from navigating anywhere else.
import './read/read.css';
import { useParams, useSearchParams } from 'react-router';
import { inlineUrl, rawUrl } from '../api/client';
import { tx } from '../i18n';
import { Icon } from '../ui/Icon';
import { Spinner } from '../ui/InlineError';
import { useFileMedia } from './read/FileView';
import { parseRev } from './read/ReadPage';

const t = tx.media;

export function ViewPage() {
  const { id = '' } = useParams();
  const [search] = useSearchParams();
  const rev = parseRev(search.get('rev'));
  // The space is not known here (only the id); the query is keyed by the id alone.
  const media = useFileMedia('', id, rev);
  if (media.isPending) return <Spinner />;
  const m = media.data;
  return (
    <div className="viewp">
      <p className="viewp-banner" role="note">
        <Icon name="alert" size="sm" />
        {t.viewBanner}
      </p>
      {m && m.class === 'html' && m.inline ? (
        <iframe className="viewp-frame" sandbox="" referrerPolicy="no-referrer" src={inlineUrl(m.doc_id, m.rev)} title={t.viewFrame} />
      ) : (
        <div className="viewp-refused">
          <p>{t.viewRefused}</p>
          <a className="btn" href={rawUrl(id, rev)} download>
            <Icon name="arrow" size="sm" />
            {tx.common.download}
          </a>
        </div>
      )}
    </div>
  );
}
