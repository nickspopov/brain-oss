import type { ReactNode } from 'react';

/** AuditGroup (`.grp`): a sentence ("Read **Backlog** in Hive") · count · when; refusals carry a Tag. */
export function AuditGroup({ sentence, count, when, whenTitle, tag }: { sentence: ReactNode; count: number; when: string; whenTitle?: string; tag?: ReactNode }) {
  return (
    <li className="grp">
      <span className="ti">
        {sentence}
        {tag}
      </span>
      <span className="ct">{count}×</span>
      <span className="ag" title={whenTitle}>
        {when}
      </span>
    </li>
  );
}
