import { useState, type KeyboardEvent } from 'react';
import { tx } from '../i18n';
import { Button } from './Button';
import { InlineError } from './InlineError';

export type ComposerState = 'idle' | 'sending' | 'failed' | 'ack-failed';

/**
 * Composer (`.reply`): text area · hint (To · thread · ⌘↵) · Cancel · Send · Send and mark done (primary).
 * States: empty (Send disabled); sending; failed (text kept, Retry); sent-but-ack-failed ("Reply sent; marking done
 * failed · Retry": the reply stays, only the ack is retried — assumption (e)).
 */
export function Composer({
  to,
  thread,
  state = 'idle',
  onSend,
  onCancel,
  onRetryAck,
  autoFocus = true,
}: {
  to: string;
  thread: string;
  state?: ComposerState;
  onSend: (text: string, markDone: boolean) => void;
  onCancel: () => void;
  onRetryAck?: () => void;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState('');
  const sending = state === 'sending';
  const empty = text.trim() === '';
  const send = (done: boolean) => !empty && !sending && onSend(text, done);
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send(true);
    } else if (e.key === 'Escape') onCancel();
  };
  return (
    <div className="reply">
      <textarea aria-label={tx.ui.composerLabel(to)} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} autoFocus={autoFocus} disabled={sending} />
      {state === 'failed' && <InlineError message={tx.ui.sendFailed} onRetry={() => send(false)} retryLabel={tx.ui.retry} />}
      {state === 'ack-failed' && <InlineError message={tx.ui.ackFailed} onRetry={onRetryAck} retryLabel={tx.ui.retry} />}
      <div className="bar">
        <span className="hint t1">{tx.ui.composerHint(to, thread)}</span>
        <Button variant="quiet" onClick={onCancel}>
          {tx.ui.cancel}
        </Button>
        <Button disabled={empty} busy={sending} onClick={() => send(false)}>
          {tx.ui.send}
        </Button>
        <Button variant="primary" disabled={empty} busy={sending} busyLabel={tx.ui.sending} onClick={() => send(true)}>
          {tx.ui.sendDone}
        </Button>
      </div>
    </div>
  );
}
