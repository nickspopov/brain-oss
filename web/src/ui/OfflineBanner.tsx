import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { isReachable, onReachability } from '../api/client';
import { tx } from '../i18n';
import { Button } from './Button';
import { Icon } from './Icon';

const RETRY_SECONDS = 10;

/**
 * "Brain is not reachable · retrying" with a countdown (spec §7): one banner while every call fails with a network error
 * or a 5xx; at zero the active queries run again. Nothing on the screen is cleared.
 */
export function OfflineBanner() {
  const qc = useQueryClient();
  const [ok, setOk] = useState(isReachable);
  const [left, setLeft] = useState(RETRY_SECONDS);
  useEffect(() => onReachability(setOk), []);
  useEffect(() => {
    if (ok) return;
    setLeft(RETRY_SECONDS);
    const t = setInterval(() => {
      setLeft((s) => {
        if (s > 1) return s - 1;
        void qc.refetchQueries({ type: 'active' });
        return RETRY_SECONDS;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [ok, qc]);
  if (ok) return null;
  return (
    <div className="offline" role="status">
      <Icon name="alert" />
      <span>{tx.shell.offline(left)}</span>
      <Button variant="quiet" onClick={() => void qc.refetchQueries({ type: 'active' })}>
        {tx.shell.retryNow}
      </Button>
    </div>
  );
}
