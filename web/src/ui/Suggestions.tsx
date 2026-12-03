import { tx } from '../i18n';
import { Button } from './Button';

/** Suggestions (`.sugg`): buttons from the message's `options` (never parsed from text). A click = Send and mark done. */
export function Suggestions({ options, onPick, busy }: { options: string[]; onPick: (text: string) => void; busy?: boolean }) {
  if (options.length === 0) return null;
  return (
    <div className="sugg" role="group" aria-label={tx.ui.suggestions}>
      {options.map((o) => (
        <Button key={o} disabled={busy} onClick={() => onPick(o)}>
          {o}
        </Button>
      ))}
    </div>
  );
}
