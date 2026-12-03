import { Fragment, type ReactNode } from 'react';
import { tx } from '../i18n';
import { CheckRow } from './Toggle';

/**
 * AskSentence (`.ask`): a sentence of Select-likes ("Show what [Coder] did in [any space] during [the last 7 days] with
 * [ops] and [any outcome]") and the toggle "Hide polling and page loads". `parts` alternate words and pickers.
 */
export function AskSentence({ label, parts, hidePolling, onHidePolling }: { label: string; parts: ReactNode[]; hidePolling: boolean; onHidePolling: (v: boolean) => void }) {
  return (
    <form className="ask" role="search" aria-label={label} onSubmit={(e) => e.preventDefault()}>
      {parts.map((p, i) => (
        <Fragment key={i}>{typeof p === 'string' ? <span>{p}</span> : p}</Fragment>
      ))}
      <CheckRow checked={hidePolling} onChange={onHidePolling} label={tx.ui.hidePolling} />
    </form>
  );
}
