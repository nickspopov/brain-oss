import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { Link, type LinkProps } from 'react-router';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

/** IconButton (`.ib`): a 16-px icon whose name is the accessible label and the tooltip. 40 px (44-px target) on a phone. */
export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }>(function IconButton(
  { icon, label, className, type = 'button', ...rest },
  ref,
) {
  return (
    <button ref={ref} type={type} className={cx('ib', className)} aria-label={label} title={label} {...rest}>
      <Icon name={icon} />
    </button>
  );
});

export function IconLink({ icon, label, className, ...rest }: LinkProps & { icon: IconName; label: string }) {
  return (
    <Link className={cx('ib', className)} aria-label={label} title={label} {...rest}>
      <Icon name={icon} />
    </Link>
  );
}
