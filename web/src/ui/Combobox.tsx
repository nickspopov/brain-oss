import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './cx';
import { useDismiss } from './useDismiss';

export interface ComboOption {
  value: string;
  /** Main text of the row (display name). */
  label: string;
  /** Secondary text after the label: handle, "managed by …". */
  detail?: string;
  badge?: ReactNode;
  /** A second, muted line: the profile's "what I do". */
  hint?: string;
}

/**
 * Pick one of a known set by typing (WAI-ARIA combobox with a listbox popup). Only `options` can be chosen: free text
 * that matches none is not a value (`onChange('')`). Styled as a Picker (`.field` + `.menu` + `.opt`).
 */
export function Combobox({
  id,
  label,
  options,
  value,
  onChange,
  placeholder,
  empty,
  autoFocus,
}: {
  id: string;
  label: string;
  options: ComboOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Shown when nothing matches. */
  empty: string;
  autoFocus?: boolean;
}) {
  const chosen = options.find((o) => o.value === value);
  const [text, setText] = useState(chosen?.label ?? '');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listId = `${id}-list`;
  const close = useRef(() => setOpen(false)).current;
  useDismiss(open, close, ref);
  useEffect(() => {
    if (chosen) setText(chosen.label);
  }, [chosen]);

  const q = text.trim().toLowerCase();
  const shown = chosen && chosen.label === text ? options : options.filter((o) => !q || `${o.label} ${o.value} ${o.detail ?? ''}`.toLowerCase().includes(q));
  const pick = (o: ComboOption) => {
    onChange(o.value);
    setText(o.label);
    setOpen(false);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(a + 1, shown.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter' && open && shown[active]) {
      e.preventDefault();
      pick(shown[active]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };
  return (
    <div ref={ref} className="pick">
      <input
        id={id}
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && shown[active] ? `${id}-opt-${active}` : undefined}
        autoComplete="off"
        autoFocus={autoFocus}
        placeholder={placeholder}
        value={text}
        className="inp"
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={onKey}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setActive(0);
          const exact = options.find((o) => o.value === e.target.value.trim().toLowerCase());
          onChange(exact ? exact.value : '');
        }}
      />
      {open && (
        <ul id={listId} role="listbox" aria-label={label} className="menu menu-pop wide" data-scroll>
          {shown.length === 0 && <li className="opt none">{empty}</li>}
          {shown.map((o, i) => (
            <li
              key={o.value}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={o.value === value}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o)}
              className={cx('opt', i === active && 'active')}
              style={{ flexWrap: 'wrap', columnGap: 'var(--gap-inline)', rowGap: 0 }}
            >
              <span style={{ fontWeight: 600 }}>{o.label}</span>
              {o.detail && <span className="sub">{o.detail}</span>}
              {o.badge}
              {o.hint && (
                <span className="sub" style={{ flexBasis: '100%' }}>
                  {o.hint}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
