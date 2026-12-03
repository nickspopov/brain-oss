import { useEffect, useState } from 'react';

/** Skeleton: static blocks at the size of the rows they replace (no shimmer), shown only after 300 ms (spec §7). */
export function Skeleton({ rows = 3, label, delay = 300 }: { rows?: number; label: string; delay?: number }) {
  const [shown, setShown] = useState(delay <= 0);
  useEffect(() => {
    if (delay <= 0) return;
    const t = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(t);
  }, [delay]);
  return (
    <div role="status" aria-label={label} className="skel-rows">
      {shown &&
        Array.from({ length: rows }, (_, i) => (
          <div key={i} aria-hidden="true">
            <span className="skel" style={{ height: 'var(--s3)', width: '40%' }} />
            <span className="skel" style={{ height: 'var(--s4)', width: i % 2 ? '70%' : '85%', marginTop: 'var(--s2)' }} />
          </div>
        ))}
    </div>
  );
}
