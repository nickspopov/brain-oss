import type { SelectHTMLAttributes } from 'react';
import { Icon } from './Icon';

/**
 * The native select (keyboard, screen readers and phones for free) without the native arrow: width follows the
 * content between --sel-min and --sel-max; the chevron sits inside the right edge.
 */
export function Select({ className = '', children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={`selbox ${className}`}>
      <select {...props}>{children}</select>
      <Icon name="down" size="sm" />
    </span>
  );
}
