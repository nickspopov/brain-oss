// Manage (spec §2.1, §8): the task list beside the open task on desktop and medium; on a phone the list is the first
// screen and a task opens on its own screen. Only with the admin capability (App renders not-found otherwise).
import { Outlet, useLocation } from 'react-router';
import { tx } from '../../i18n';
import { TaskList, type Task } from '../../ui/TaskList';
import { PHONE_QUERY, useMedia } from '../../ui/useMedia';
import { ConnectAgentPage } from './Connect';
import { managePaths } from './paths';

const t = tx.manage;

export function manageTasks(): { label: string; tasks: Task[] }[] {
  return [
    {
      label: t.groups.people,
      tasks: [
        { to: managePaths.connect(), icon: 'plus', ...t.tasks.connect },
        { to: managePaths.access(), icon: 'eye', ...t.tasks.access },
        { to: managePaths.audit(), icon: 'pulse', ...t.tasks.audit },
        { to: managePaths.agents(), icon: 'lock', ...t.tasks.agents },
      ],
    },
    {
      label: t.groups.setup,
      tasks: [
        { to: managePaths.groups(), icon: 'people', ...t.tasks.groups },
        { to: managePaths.newSpace(), icon: 'folder', ...t.tasks.newSpace },
        { to: managePaths.settings(), icon: 'manage', ...t.tasks.settings },
      ],
    },
  ];
}

/** The task a Manage address belongs to (the list marks it). */
export function taskOf(pathname: string): string | undefined {
  const seg = pathname.split('/').filter(Boolean);
  if (seg[0] !== 'manage' || seg.length < 2) return undefined;
  switch (seg[1]) {
    case 'connect':
      return managePaths.connect();
    case 'access':
      return managePaths.access();
    case 'audit':
      return managePaths.audit();
    case 'agents':
      return managePaths.agents();
    case 'groups':
      return managePaths.groups();
    case 'spaces':
      return managePaths.newSpace();
    case 'settings':
      return managePaths.settings();
  }
  return undefined;
}

export function ManageLayout() {
  const { pathname } = useLocation();
  const phone = useMedia(PHONE_QUERY);
  const index = taskOf(pathname) === undefined;
  // Desktop: /manage opens the first task beside the list; phone: the list alone.
  const selected = index ? (phone ? undefined : managePaths.connect()) : taskOf(pathname);
  return (
    <div className="manage">
      <TaskList label={t.tasksLabel} groups={manageTasks()} selected={selected} />
      <div className="manage-main">{index ? phone ? null : <ConnectAgentPage /> : <Outlet />}</div>
    </div>
  );
}
