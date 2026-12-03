import { tx } from '../i18n';
import { ButtonLink } from './Button';

export interface DiffLine {
  op: 'ctx' | 'add' | 'del';
  text: string;
}

/** Changed lines shown in place at most (spec §4): more → "Open document" instead of a diff. */
export const INLINE_DIFF_MAX = 6;

/** InlineDiff (`.diff`): context, removed and added lines in mono. */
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
  return (
    <div className="diff" role="group" aria-label={tx.ui.diffLabel}>
      {lines.map((l, i) => (
        <div key={i} className={l.op}>
          {l.op === 'add' && <span className="sr-only">+</span>}
          {l.op === 'del' && <span className="sr-only">−</span>}
          {l.text}
        </div>
      ))}
    </div>
  );
}
