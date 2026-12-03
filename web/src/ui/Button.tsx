import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export type ButtonVariant = 'default' | 'primary' | 'quiet' | 'danger';

interface Look {
  variant?: ButtonVariant;
  lg?: boolean;
  icon?: IconName;
}

const cls = ({ variant = 'default', lg }: Look, extra?: string) => cx('btn', variant !== 'default' && variant, lg && 'lg', extra);

/**
 * Button (`.btn`): optional 14-px icon + label; variants default, primary, quiet, danger; `lg`. `busy` shows the busy
 * label ("Sending…") and disables the button (spec §3.5: no spinners on rows). 44 px tall on a phone (CSS).
 */
export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & Look & { busy?: boolean; busyLabel?: ReactNode }>(
  function Button({ variant, lg, icon, busy, busyLabel, className, children, disabled, type = 'button', ...rest }, ref) {
    return (
      <button ref={ref} type={type} className={cls({ variant, lg }, className)} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
        {icon && <Icon name={icon} size="sm" />}
        {busy && busyLabel ? busyLabel : children}
      </button>
    );
  },
);

/** A link that looks like a Button. */
export function ButtonLink({ variant, lg, icon, className, children, ...rest }: LinkProps & Look) {
  return (
    <Link className={cls({ variant, lg }, className)} {...rest}>
      {icon && <Icon name={icon} size="sm" />}
      {children}
    </Link>
  );
}
