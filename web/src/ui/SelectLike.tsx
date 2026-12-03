import { useId, useRef, useState } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';
import type { PickerOption } from './Picker';
import { useDismiss } from './useDismiss';

/**
 * Select-like (`.field.sel-like`): the value and a chevron; opens a menu of a finite set (never free text). With no
 * value it shows the placeholder (`.ph`).
 */
export function SelectLike({ label, options, value, onChange, placeholder }: { label: string; options: PickerOption[]; value: string; onChange: (v: string) => void; placeholder: string }) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const close = useRef(() => setOpen(false)).current;
  useDismiss(open, close, ref);
  const chosen = options.find((o) => o.value === value);
  return (
    <div className="pick" ref={ref}>
      <button type="button" className="field sel-like" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${label}: ${chosen?.label ?? placeholder}`} onClick={() => setOpen((v) => !v)}>
        <span className={cx('v t1', !chosen && 'ph')}>{chosen?.label ?? placeholder}</span>
        <Icon name="down" size="sm" className="chev" />
      </button>
      {open && (
        <ul id={id} role="listbox" aria-label={label} className="menu menu-pop wide" data-scroll>
          {options.map((o) => (
            <li
              key={o.value}
              role="option"
              tabIndex={0}
              aria-selected={o.value === value}
              className="opt"
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onChange(o.value);
                  setOpen(false);
                }
              }}
            >
              {o.lead}
              <span className="b">
                <span className="t1" style={{ display: 'block' }}>{o.label}</span>
                {o.sub && <span className="sub t1" style={{ display: 'block' }}>{o.sub}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
