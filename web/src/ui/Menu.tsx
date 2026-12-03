import { useId, useRef, useState, type ReactNode } from 'react';
import { cx } from './cx';
import { useDismiss } from './useDismiss';

/** Class of a menu item (links and buttons with role="menuitem"). */
export const MENU_ITEM = 'mi';

/**
 * A button that opens a small menu (`.menu`): the ⋯ menus, the account menu. `children` gets `close` so an item can
 * close the menu after acting. Opens with the 4-px rise (`--dur-1`).
 */
export function Menu({
  label,
  button,
  buttonClass,
  align = 'right',
  up = false,
  named = false,
  children,
}: {
  label: string;
  button: ReactNode;
  /** The button content already names it (visible text must be part of the name, WCAG 2.5.3): no aria-label. */
  named?: boolean;
  buttonClass?: string;
  align?: 'left' | 'right';
  /** Open above the button (the sidebar footer). */
  up?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useRef(() => setOpen(false)).current;
  useDismiss(open, close, ref);
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={named ? undefined : label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}
        className={buttonClass ?? 'btn'}
      >
        {button}
      </button>
      {open && (
        <div id={id} role="menu" aria-label={label} className={cx('menu menu-pop', align, up && 'up')}>
          {children(close)}
        </div>
      )}
    </div>
  );
}
