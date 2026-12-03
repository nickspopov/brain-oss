import { useId, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

/** GroupRow (`.grp-row` + `.grp-body`): chevron · label · count · optional Tag; collapsed by default. */
export function GroupRow({ label, count, tag, defaultOpen = false, open: openProp, onToggle, children }: { label: string; count: number; tag?: ReactNode; defaultOpen?: boolean; open?: boolean; onToggle?: (open: boolean) => void; children: ReactNode }) {
  const [own, setOwn] = useState(defaultOpen);
  const open = openProp ?? own;
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="grp-row"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOwn(!open);
          onToggle?.(!open);
        }}
      >
        <span className="chev">
          <Icon name="right" size="sm" />
        </span>
        <span className="nm t1">{label}</span>
        <span className="n">{count}</span>
        {tag}
      </button>
      {open && (
        <div className="grp-body" id={id}>
          {children}
        </div>
      )}
    </>
  );
}
