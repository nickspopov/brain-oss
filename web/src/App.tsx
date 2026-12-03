import { useQuery } from '@tanstack/react-query';
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from 'react-router';
import { api } from './api/client';
import type { SessionPrincipal } from './api/types';
import { tx } from './i18n';
import { proposalTarget, redirectTarget } from './lib/redirects';
import { routes } from './lib/routes';
import { AccountPage } from './pages/AccountPage';
import { DocPage } from './pages/DocPage';
import { EditPage, NewDocPage } from './pages/EditPage';
import { ExportPage } from './pages/ExportPage';
import { HistoryPage } from './pages/HistoryPage';
import { InboxPage } from './pages/InboxPage';
import { LoginPage } from './pages/LoginPage';
import { NewSpacePage } from './pages/NewSpacePage';
import { SearchPage } from './pages/SearchPage';
import { SpacePage } from './pages/SpacePage';
import { SpacesPage } from './pages/SpacesPage';
import { TrashPage } from './pages/TrashPage';
import { ProposalHistory, ProposalPage } from './pages/today/ProposalReview';
import { TodayPage } from './pages/today/TodayPage';
import { ActivityPage } from './pages/activity/ActivityPage';
import { PeoplePage } from './pages/people/PeoplePage';
import { PersonConversationsPage } from './pages/people/PersonConversationsPage';
import { PersonPage } from './pages/people/PersonPage';
import { ThreadPage } from './pages/thread/ThreadPage';
import { ExplainRedirect, GroupsAdminPage } from './pages/admin/AccessAdmin';
import { AuditAdminPage } from './pages/admin/AuditAdmin';
import { ConnectAgentPage } from './pages/admin/ConnectAgent';
import { PrincipalAdminPage, PrincipalsAdminPage } from './pages/admin/PrincipalsAdmin';
import { SettingsAdminPage } from './pages/admin/SettingsAdmin';
import { useSession } from './session';
import { AppShell } from './ui/AppShell';
import { ErrorView, NotFound, Spinner } from './ui/InlineError';
import { PageHead } from './ui/PageHead';
import { TaskList } from './ui/TaskList';

/**
 * /proposals/:id redirects to Read's `?proposal=` (lib/redirects.ts, the row marked `pending: 'W8'`) once Read shows
 * it; until then it renders the proposal page of Today (pages/today/ProposalReview.tsx). /proposals redirects (W7).
 */
const PROPOSAL_ID_REDIRECT = false;

export function App() {
  const session = useSession();
  const location = useLocation();
  if (session.isPending) return <Spinner />;
  if (session.isError) return <ErrorView error={session.error} />;
  const principal = session.data;
  if (!principal) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to={`${routes.login()}?next=${encodeURIComponent(location.pathname + location.search)}`} replace />} />
      </Routes>
    );
  }
  const admin = principal.admin;
  // Without the admin capability Manage (and the old /admin) does not exist: no screens, no requests, the normal
  // not-found view (spec §2.2).
  const adminOnly = admin ? <Outlet /> : <NotFound />;
  return (
    <Routes>
      <Route path="/login" element={<Navigate to="/" replace />} />
      <Route element={<AppShell principal={principal} />}>
        {/* Today: the waiting list (W7, spec §6). */}
        <Route index element={<TodayPage principal={principal} />} />
        <Route path="activity" element={<ActivityRoute principal={principal} />} />
        <Route path="library" element={<SpacesPage />} />
        <Route path="library/homes" element={<SpacesPage />} />
        <Route path="library/archived" element={<SpacesPage />} />
        <Route path="search" element={<SearchPage />} />
        <Route path="inbox" element={<InboxPage />} />
        <Route path="c/:thread" element={<ThreadPage principal={principal} />} />
        <Route path="export" element={<ExportPage />} />
        <Route path="account" element={<AccountPage principal={principal} />} />
        <Route path="s/:space" element={<SpacePage />} />
        <Route path="s/:space/conversations" element={<SpacePage tab="messages" />} />
        <Route path="s/:space/members" element={<SpacePage tab="members" />} />
        <Route path="s/:space/settings" element={<SpacePage tab="settings" />} />
        <Route path="s/:space/d/*" element={<DocPage />} />
        <Route path="s/:space/edit/*" element={<EditPage />} />
        <Route path="s/:space/history/*" element={<HistoryPage />} />
        <Route path="s/:space/new" element={<NewDocPage />} />
        <Route path="s/:space/trash" element={<TrashPage />} />
        {/* People & agents, the agent / person page and its conversations (W9), for everyone. */}
        <Route path="people" element={<PeoplePage principal={principal} />} />
        <Route path="people/:name" element={<PersonPage principal={principal} />} />
        <Route path="people/:name/conversations" element={<PersonConversationsPage principal={principal} />} />
        <Route path="manage" element={adminOnly}>
          <Route index element={<ManageInterim />} />
          <Route path="connect" element={<ConnectAgentPage />} />
          <Route path="audit" element={<AuditAdminPage />} />
          <Route path="access" element={<ExplainRedirect />} />
          <Route path="agents/:name/:tab" element={<PrincipalAdminPage />} />
          <Route path="groups" element={<GroupsAdminPage />} />
          <Route path="spaces" element={<Navigate to={routes.library()} replace />} />
          <Route path="spaces/new" element={<NewSpacePage />} />
          <Route path="settings" element={<SettingsAdminPage />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        {/* v0.4.1 addresses (spec §2.2, lib/redirects.ts). */}
        <Route path="handoff" element={<LegacyRedirect />} />
        <Route path="feed" element={<LegacyRedirect />} />
        <Route path="proposals" element={<LegacyRedirect />} />
        <Route path="proposals/:id" element={PROPOSAL_ID_REDIRECT ? <ProposalRedirect /> : <ProposalPage />} />
        <Route path="s/:space/messages" element={<LegacyRedirect />} />
        <Route path="new-space" element={<LegacyRedirect />} />
        <Route path="admin" element={adminOnly}>
          <Route index element={<LegacyRedirect />} />
          {/* Pending W10 (lib/redirects.ts): the administrators' list and overview stay at their old addresses until
              Manage has them; /people and /people/:name are People & agents (W9). */}
          <Route path="agents" element={<PrincipalsAdminPage />} />
          <Route path="agents/:name" element={<PrincipalAdminPage />} />
          <Route path="*" element={<LegacyRedirect />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}

/** An old address → its new one (replace, query kept); an unknown old address → not found. */
export function LegacyRedirect() {
  const { pathname, search, state } = useLocation();
  const to = redirectTarget(pathname, search);
  // The state travels along (a screen that navigates to an old address may pass a notice, e.g. "Agent … created").
  return to ? <Navigate to={to} replace state={state} /> : <NotFound />;
}

/** /proposals/:id → the document with the proposal open over it, resolved with proposal_get; not_found → not found. */
export function ProposalRedirect() {
  const { id = '' } = useParams();
  const q = useQuery({ queryKey: ['proposal', id], queryFn: () => api.proposalGet(id), retry: false });
  if (q.isPending) return <Spinner />;
  if (q.isError) return <NotFound />;
  return <Navigate to={proposalTarget(id, q.data.proposal)} replace />;
}

/**
 * All activity (W9). The old /proposals?status=… lands on `/activity?kind=proposals&status=…` (spec §2.2): with a
 * `status` that is the proposals by status from Today's proposal page (W7), whose tabs keep `status` in the address;
 * `kind=proposals` without a status is All activity's own Proposals filter.
 */
function ActivityRoute({ principal }: { principal: SessionPrincipal }) {
  const params = new URLSearchParams(useLocation().search);
  if (params.get('kind') === 'proposals' && params.has('status')) return <ProposalHistory />;
  return <ActivityPage principal={principal} />;
}

/** Manage until W10: the task list. Each task opens the existing administration screen. */
function ManageInterim() {
  const t = tx.shell.tasks;
  const task = (to: string, icon: Parameters<typeof TaskList>[0]['groups'][number]['tasks'][number]['icon'], t: { name: string; description: string }) => ({ to, icon, ...t });
  return (
    <div className="page">
      <PageHead title={tx.shell.manageTitle} lede={tx.shell.manageLede} />
      <div style={{ marginTop: 'var(--s6)', maxWidth: 'var(--form-w)' }}>
        <TaskList
          label={tx.shell.manageTitle}
          groups={[
            { label: tx.shell.manageGroups.people, tasks: [task(routes.manage.connect(), 'plus', t.connect), task(routes.people(), 'people', t.people), task(routes.manage.groups(), 'people', t.groups)] },
            { label: tx.shell.manageGroups.access, tasks: [task(routes.manage.access(), 'eye', t.access), task(routes.manage.audit(), 'pulse', t.audit)] },
            { label: tx.shell.manageGroups.brain, tasks: [task(routes.manage.newSpace(), 'folder', t.newSpace), task(routes.library(), 'library', t.spaces), task(routes.manage.settings(), 'manage', t.settings)] },
          ]}
        />
      </div>
    </div>
  );
}

export type { SessionPrincipal };
