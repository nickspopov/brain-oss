import { ApiError } from '../api/client';
import { tx } from '../i18n';
import { Button, ButtonLink } from './Button';
import { Icon } from './Icon';

/** Human-readable error text; `not_found` doesn't distinguish "doesn't exist" from "no access". */
export function errorText(err: unknown): string {
  const code = err instanceof ApiError ? err.code : (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return tx.errors.generic;
  switch (code) {
    case 'not_found':
      return tx.errors.not_found;
    case 'forbidden':
      return tx.errors.forbidden;
    case 'purged':
      return tx.errors.purged;
    case 'rate_limited':
      return tx.errors.rate_limited;
    case 'network':
      return tx.errors.network;
    case 'unsupported':
      return tx.errors.unsupported;
    default:
      return (err instanceof ApiError && err.message) || tx.errors.server;
  }
}

/** InlineError: `--err` icon · one sentence · Retry, in the block that failed; other blocks keep working (spec §7). */
export function InlineError({ message, onRetry, retryLabel = 'Retry' }: { message: string; onRetry?: () => void; retryLabel?: string }) {
  return (
    <div className="ierr" role="alert">
      <Icon name="alert" />
      <p>{message}</p>
      {onRetry && (
        <Button variant="quiet" onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
    </div>
  );
}

/** A failed load as one alert (screens not yet rebuilt). */
export function ErrorView({ error }: { error: unknown }) {
  return (
    <div role="alert" className="alert">
      {errorText(error)}
    </div>
  );
}

/** Not found and no access look the same (spec §7): the sentence, a hint, Find and "Back to Today". */
export function NotFound() {
  return (
    <div className="notfound">
      <div role="alert" className="alert">
        {tx.errors.not_found}
      </div>
      <p>{tx.shell.notFoundHint}</p>
      <div className="acts">
        <ButtonLink to="/search" icon="search">
          {tx.shell.findSomething}
        </ButtonLink>
        <ButtonLink to="/" variant="quiet">
          {tx.shell.backToToday}
        </ButtonLink>
      </div>
    </div>
  );
}

/** Loading text for screens not yet rebuilt (the screenshot tour waits for it to go). */
export function Spinner({ label = tx.common.loading }: { label?: string }) {
  return (
    <div role="status" className="status">
      {label}
    </div>
  );
}
