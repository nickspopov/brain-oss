import { forwardRef, type InputHTMLAttributes } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

/** Field (`.field`): an input with an optional leading icon. The label is required (visible or `aria-label`). */
export const Field = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { icon?: IconName; label: string; wrapClassName?: string }>(
  function Field({ icon, label, wrapClassName, ...rest }, ref) {
    return (
      <label className={cx('field', wrapClassName)}>
        {icon && <Icon name={icon} />}
        <span className="sr-only">{label}</span>
        <input ref={ref} {...rest} />
      </label>
    );
  },
);
