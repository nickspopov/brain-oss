import type { ReactNode } from 'react';

/** PageHead: eyebrow (date / kind), the one display title of the page, a lede in the reading face. */
export function PageHead({ eyebrow, title, lede, children }: { eyebrow?: ReactNode; title: ReactNode; lede?: ReactNode; children?: ReactNode }) {
  return (
    <header>
      {eyebrow && <div className="eyebrow">{eyebrow}</div>}
      <h1 className="display">{title}</h1>
      {lede && <p className="lede">{lede}</p>}
      {children}
    </header>
  );
}
