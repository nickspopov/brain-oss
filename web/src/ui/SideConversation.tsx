import { useState, type ReactNode } from 'react';
import { tx } from '../i18n';
import { Icon } from './Icon';

/** SideConversation (`.aside-conv`): "Same subject: Coder ↔ Ops · 2 messages", messages folded; only from `related_to`. */
export function SideConversation({ a, b, count, pair, children }: { a: string; b: string; count: number; pair?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <aside className="aside-conv">
      <button type="button" className="cap" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {pair}
        <span className="t1">{tx.ui.sameSubject(a, b, count)}</span>
        <Icon name={open ? 'down' : 'right'} size="sm" />
      </button>
      {open && <div>{children}</div>}
    </aside>
  );
}
