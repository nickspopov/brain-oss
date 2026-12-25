import { cx } from './cx';

export type AvatarSize = 's' | 'm' | 'l' | 'xl';

/** Stable hue 1–8 from the principal's id or handle (FNV-1a), so a principal keeps its colour everywhere. */
export function hueOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 8) + 1;
}

/**
 * The one rule for initials, people, agents and spaces alike: two letters or digits from the display name without what
 * stands in parentheses ("Atlas lead" → AL, "coder" → CO, "Ops (resident)" → OP).
 */
export function initialsOf(name: string): string {
  const plain = name.replace(/\([^)]*\)?/g, ' ').trim();
  const words = (/[\p{L}\p{N}]/u.test(plain) ? plain : name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase();
  return (words[0] ?? '?').slice(0, 2).toUpperCase();
}

/**
 * Avatar (`.av`): initials on a hue. Agents are square, people round (`person`), outside agents an outline (`ext`),
 * disabled principals grey (`off`). Sizes s 20, m 24, default 28, l 36, xl 56.
 */
export function Avatar({
  id,
  name,
  size,
  person,
  ext,
  off,
  decorative = true,
  className,
}: {
  /** The principal's id or handle: the hue key. */
  id: string;
  /** Display name: the initials and the tooltip. */
  name?: string;
  size?: AvatarSize;
  person?: boolean;
  ext?: boolean;
  off?: boolean;
  /** Hidden from assistive technology when the name is written next to it (the usual case). */
  decorative?: boolean;
  className?: string;
}) {
  const label = name ?? id;
  return (
    <span
      className={cx('av', size, person ? 'person' : ext ? 'ext' : off ? 'off' : `h${hueOf(id)}`, person && off && 'off', className)}
      title={label}
      aria-hidden={decorative || undefined}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
    >
      {initialsOf(label)}
    </span>
  );
}

/** AvatarPair (`.pair`): two overlapping `m` avatars (a conversation between two principals). */
type PairOne = { id: string; name?: string; person?: boolean; ext?: boolean; off?: boolean };
export function AvatarPair({ a, b }: { a: PairOne; b: PairOne }) {
  return (
    <span className="pair" aria-hidden="true">
      <Avatar size="m" {...a} />
      <Avatar size="m" {...b} />
    </span>
  );
}
