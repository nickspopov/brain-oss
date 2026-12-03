import { useEffect, useState } from 'react';

/** Phone: ≤ 720 px (spec §3.4). In em, the unit media queries resolve against the initial 16-px size (no px literals). */
export const PHONE_QUERY = '(max-width: 45em)';
/** Medium and phone: ≤ 1099 px. */
export const NARROW_QUERY = '(max-width: 68.6875em)';

/** Whether a media query matches, following changes. Without matchMedia (jsdom) it is false: the desktop layout. */
export function useMedia(query: string): boolean {
  const get = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(query).matches : false);
  const [match, setMatch] = useState(get);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [query]);
  return match;
}
