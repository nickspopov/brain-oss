import type { ReactNode } from 'react';

/** Hero (`.hero`): xl avatar · display name · facts line · "what I do" + how to reach; phone actions under it. */
export function Hero({ avatar, name, facts, say, actions }: { avatar: ReactNode; name: ReactNode; facts?: ReactNode; say?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="hero">
      {avatar}
      <div className="b">
        <h1 className="display">{name}</h1>
        {facts && <div className="facts">{facts}</div>}
        {say && <p className="say">{say}</p>}
        {actions && <div className="hero-act">{actions}</div>}
      </div>
    </header>
  );
}
