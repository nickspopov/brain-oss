// "Message …": a new conversation with one principal (spec §8: the agent page's primary action; the observer note's
// buttons). A plain `handoff_send` with a request_id (no options, due time or links, so a retry after a network failure
// is safe, §9.0.2e); on success the new thread opens.
import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { sendMessage } from '../../api/people';
import { tx } from '../../i18n';
import { Button } from '../../ui/Button';
import { InlineError } from '../../ui/InlineError';
import { Select } from '../../ui/Select';

const t = tx.people.compose;

export function MessageSheet({ to, display, spaces, spaceName, onClose }: { to: string; display: string; spaces: string[]; spaceName: (s: string) => string; onClose: () => void }) {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [space, setSpace] = useState(spaces[0] ?? '');
  const rid = useRef(crypto.randomUUID());
  const navigate = useNavigate();
  const m = useMutation({
    mutationFn: () => sendMessage({ to, title: subject.trim(), body, ...(space ? { space } : {}), request_id: rid.current }),
    onSuccess: (out) => navigate(`/c/${encodeURIComponent(out.message.thread_id)}`),
  });
  const empty = subject.trim() === '' || body.trim() === '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!empty && !m.isPending) m.mutate();
  };
  if (spaces.length === 0)
    return (
      <div className="sheet" role="dialog" aria-label={t.title(display)}>
        <p>{t.noSpace(display)}</p>
        <div className="bar">
          <Button onClick={onClose}>{t.cancel}</Button>
        </div>
      </div>
    );
  return (
    <form className="sheet" aria-label={t.title(display)} onSubmit={submit}>
      <h2>{t.title(display)}</h2>
      <label>
        {t.subject}
        <input className="inp" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} autoFocus disabled={m.isPending} />
      </label>
      <label>
        {t.body}
        <textarea value={body} onChange={(e) => setBody(e.target.value)} disabled={m.isPending} />
      </label>
      {spaces.length > 1 && (
        <label>
          {t.space}
          <Select value={space} onChange={(e) => setSpace(e.target.value)} disabled={m.isPending}>
            {spaces.map((s) => (
              <option key={s} value={s}>
                {spaceName(s)}
              </option>
            ))}
          </Select>
        </label>
      )}
      {m.isError && <InlineError message={t.failed} onRetry={() => m.mutate()} retryLabel={tx.ui.retry} />}
      <div className="bar">
        <span className="hint">{t.hint}</span>
        <Button variant="quiet" onClick={onClose}>
          {t.cancel}
        </Button>
        <Button type="submit" variant="primary" icon="mail" disabled={empty} busy={m.isPending} busyLabel={t.sending}>
          {t.send}
        </Button>
      </div>
    </form>
  );
}
