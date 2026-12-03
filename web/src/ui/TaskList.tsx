import { Link } from 'react-router';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export interface Task {
  to: string;
  icon: IconName;
  name: string;
  description: string;
}

/** TaskList (`.tasks` > `.task`): grouped tasks (icon · name · one-line description); the selected one is marked. */
export function TaskList({ label, groups, selected }: { label: string; groups: { label: string; tasks: Task[] }[]; selected?: string }) {
  return (
    <nav className={cx('tasks', selected && 'has-sel')} aria-label={label}>
      {groups.map((g) => (
        <section key={g.label}>
          <h2 className="sect">{g.label}</h2>
          <ul>
            {g.tasks.map((t) => (
              <li key={t.to}>
                <Link className={cx('task', t.to === selected && 'sel')} to={t.to} aria-current={t.to === selected ? 'page' : undefined}>
                  <Icon name={t.icon} />
                  <span className="b">
                    <span className="nm" style={{ display: 'block' }}>{t.name}</span>
                    <span className="ds" style={{ display: 'block' }}>{t.description}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </nav>
  );
}
