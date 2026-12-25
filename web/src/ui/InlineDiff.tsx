import { useMemo, useState } from 'react';
import { tx } from '../i18n';
import { parseDiff, type DiffLine, type DiffPart } from '../lib/diff';
import { Button, ButtonLink } from './Button';

export type { DiffLine };

/** Changed lines shown in place at most (spec §4): more → "Open document" instead of a diff. */
export const INLINE_DIFF_MAX = 6;
/** Lines of a long diff shown before "Show all". */
export const DIFF_SHOWN_MAX = 400;

/** The rows of a diff (`.diff`): context, removed and added lines in mono, an unchanged stretch as "… 40 lines". */
function DiffRows({ parts, label }: { parts: DiffPart[]; label: string }) {
  return (
    <div className="diff" role="group" aria-label={label}>
      {parts.map((l, i) =>
        l.op === 'gap' ? (
          <div key={i} className="gap" title={tx.ui.diffGapTitle}>
            {tx.ui.diffGap(l.lines)}
          </div>
        ) : (
          <div key={i} className={l.op}>
            {l.op === 'add' && <span className="sr-only">+</span>}
            {l.op === 'del' && <span className="sr-only">−</span>}
            {/* An empty line keeps a line's height. */}
            {l.text || '\u00a0'}
            {l.noEol && l.op !== 'ctx' && <span className="eol">{tx.ui.diffNoEol}</span>}
          </div>
        ),
      )}
    </div>
  );
}

/** InlineDiff: the few changed lines of Today's proposal card. */
export function InlineDiff({ lines, openTo }: { lines: DiffLine[]; openTo?: string }) {
  const changed = lines.filter((l) => l.op !== 'ctx').length;
  if (changed > INLINE_DIFF_MAX) {
    return (
      <p className="w-text">
        {tx.ui.diffTooLong(changed)}{' '}
        {openTo && (
          <ButtonLink to={openTo} variant="quiet">
            {tx.ui.openDocument}
          </ButtonLink>
        )}
      </p>
    );
  }
  return <DiffRows parts={lines} label={tx.ui.diffLabel} />;
}

/** A whole unified diff in the same look (the proposal page, History, a save conflict); `same`: what to say without changes; `whole`: never folded, for a
 * decision that takes everything in it. */
export function DiffView({ diff, label, same = tx.editor.noDifferences, whole = false }: { diff: string; label: string; same?: string; whole?: boolean }) {
  const d = useMemo(() => parseDiff(diff), [diff]);
  const [all, setAll] = useState(false);
  if (d.changed === 0) return <p className="dim">{same}</p>;
  const note = d.created ? tx.ui.diffCreated : d.emptied ? tx.ui.diffEmptied : d.frontmatterOnly ? tx.ui.diffFrontmatter : null;
  const cut = !all && !whole && d.parts.length > DIFF_SHOWN_MAX;
  return (
    <div className="diff-view">
      {note && <p className="dim">{note}</p>}
      <DiffRows parts={cut ? d.parts.slice(0, DIFF_SHOWN_MAX) : d.parts} label={label} />
      {cut && <Button onClick={() => setAll(true)}>{tx.ui.diffShowAll(d.parts.length)}</Button>}
    </div>
  );
}
