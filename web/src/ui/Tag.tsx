import type { ReactNode } from 'react';
import type { Trust } from '../api/types';
import { tx } from '../i18n';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export type TagTone = 'neutral' | 'warn' | 'ok' | 'acc' | 'err';

/** Tag (`.tag`): an 18-px caption chip with an optional icon; tones neutral, warn, ok, acc (and err for refusals). */
export function Tag({ tone = 'neutral', icon, title, className, children }: { tone?: TagTone; icon?: IconName; title?: string; className?: string; children: ReactNode }) {
  return (
    <span title={title} className={cx('tag', tone !== 'neutral' && tone, className)}>
      {icon && <Icon name={icon} size="sm" />}
      {children}
    </span>
  );
}

const BADGE_TONE: Record<'neutral' | 'info' | 'warn' | 'danger' | 'ok', TagTone> = { neutral: 'neutral', info: 'acc', warn: 'warn', danger: 'err', ok: 'ok' };

/** The v0.4 badge API on top of Tag (screens not yet rebuilt keep calling it). */
export function Badge({ children, tone = 'neutral', title }: { children: ReactNode; tone?: 'neutral' | 'info' | 'warn' | 'danger' | 'ok'; title?: string }) {
  return (
    <Tag tone={BADGE_TONE[tone]} title={title}>
      {children}
    </Tag>
  );
}

const TRUST_TONE: Record<Trust, TagTone> = { admin: 'ok', trusted: 'acc', limited: 'warn' };

export function TrustBadge({ trust, label }: { trust: Trust; label?: string }) {
  return (
    <Tag tone={TRUST_TONE[trust]} title={tx.ui.trustTitle(trust)}>
      {label ? `${label}: ` : ''}
      {trust}
    </Tag>
  );
}
