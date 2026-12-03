import type { Author } from '../api/types';
import { KIND_LABEL } from '../lib/format';
import { TrustBadge } from './Tag';

/** Author of an edit. Trust is hidden in lists and the feed; it is shown where it matters (proposal decisions). */
export function AuthorLine({ author, trust = false }: { author: Author; trust?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--gap-inline)' }}>
      <span style={{ fontWeight: 500 }}>{author.name}</span>
      <span className="dim" style={{ font: 'var(--t-small)' }}>
        {KIND_LABEL[author.kind] ?? author.kind}
      </span>
      {trust && <TrustBadge trust={author.trust} />}
    </span>
  );
}
