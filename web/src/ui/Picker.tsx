import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { useDismiss } from './useDismiss';

export interface PickerOption {
  value: string;
  label: string;
  /** Second line (muted). */
  sub?: string;
  /** Leading icon or avatar. */
  lead?: ReactNode;
}

/** `text` with the first case-insensitive match of `q` in <mark>. */
export function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

/**
 * Picker (`.pick` + `.menu` + `.opt`): a filter field and a listbox of options (icon/avatar, label with <mark>, sub-line).
 * States: at rest, open, no match (`empty`), loading options (`loading`). Only listed options can be chosen.
 */
export function Picker({
  label,
  options,
  value,
  onChange,
  placeholder,
  empty,
  loading,
  loadingLabel,
  icon = 'search',
}: {
  label: string;
  options: PickerOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  empty: string;
  loading?: boolean;
  loadingLabel?: string;
  icon?: IconName;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const close = useRef(() => setOpen(false)).current;
  useDismiss(open, close, ref);
  const shown = options.filter((o) => !q || `${o.label} ${o.value} ${o.sub ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const chosen = options.find((o) => o.value === value);
  const pick = (o: PickerOption) => {
    onChange(o.value);
    setQ('');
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
    }
  };
  return (
    <div className="pick" ref={ref}>
      <div className="field">
        <Icon name={icon} />
        <input
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={open && shown[active] ? `${id}-${active}` : undefined}
          autoComplete="off"
          placeholder={chosen?.label ?? placeholder}
          value={q}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={onKey}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            setActive(0);
          }}
        />
      </div>
      {open && (
        <ul id={`${id}-list`} role="listbox" aria-label={label} className="menu menu-pop wide" data-scroll>
          {loading && <li className="opt none">{loadingLabel}</li>}
          {!loading && shown.length === 0 && <li className="opt none">{empty}</li>}
          {!loading &&
            shown.map((o, i) => (
              <li
                key={o.value}
                id={`${id}-${i}`}
                role="option"
                aria-selected={o.value === value}
                className={cx('opt', i === active && 'active')}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(o)}
              >
                {o.lead}
                <span className="b">
                  <span className="t1" style={{ display: 'block' }}>
                    <Highlight text={o.label} q={q} />
                  </span>
                  {o.sub && <span className="sub t1" style={{ display: 'block' }}>{o.sub}</span>}
                </span>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}
