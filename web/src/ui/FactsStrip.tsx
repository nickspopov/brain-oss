import type { ReactNode } from 'react';
import { Link } from 'react-router';

export interface Fact {
  label: string;
  link?: { to: string; label: string };
  value: ReactNode;
  sub?: ReactNode;
}

/** FactsStrip (`.facts3`): three facts (label + link, value, sub-line). A fact the viewer may not see is left out. */
export function FactsStrip({ facts }: { facts: Fact[] }) {
  return (
    <div className="facts3">
      {facts.map((f) => (
        <div className="fact" key={f.label}>
          <div className="k">
            {f.label}
            {f.link && <Link to={f.link.to}>{f.link.label}</Link>}
          </div>
          <div className="v">{f.value}</div>
          {f.sub && <div className="s">{f.sub}</div>}
        </div>
      ))}
    </div>
  );
}
