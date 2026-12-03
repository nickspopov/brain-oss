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
import { FeedPage } from './pages/FeedPage';
import { HistoryPage } from './pages/HistoryPage';
import { InboxPage } from './pages/InboxPage';
import { LoginPage } from './pages/LoginPage';
import { NewSpacePage } from './pages/NewSpacePage';
import { ProposalPage, ProposalsPage } from './pages/ProposalsPage';
import { SearchPage } from './pages/SearchPage';
import { SpacePage } from './pages/SpacePage';
import { SpacesPage } from './pages/SpacesPage';
import { TrashPage } from './pages/TrashPage';
import { ExplainRedirect, GroupsAdminPage } from './pages/admin/AccessAdmin';
import { AuditAdminPage } from './pages/admin/AuditAdmin';
import { ConnectAgentPage } from './pages/admin/ConnectAgent';
import { PrincipalAdminPage, PrincipalsAdminPage } from './pages/admin/PrincipalsAdmin';
import { SettingsAdminPage } from './pages/admin/SettingsAdmin';
import { useSession } from './session';
import { AppShell } from './ui/AppShell';
import { ButtonLink } from './ui/Button';
import { ErrorView, NotFound, Spinner } from './ui/InlineError';
import { PageHead } from './ui/PageHead';
import { TaskList } from './ui/TaskList';
import { useTopBar } from './ui/TopBar';

/**
 * W7 switches this on when Today understands `?only=proposals` and Read shows `?proposal=`: then /proposals and
 * /proposals/:id redirect (lib/redirects.ts rows marked `pending: 'W7'`). Until then they render the v0.4.1 pages.
 */
const PROPOSAL_REDIRECTS = false;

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
        {/* Today: the waiting list (W7). Until then the Inbox, which is what waits for you. */}
        <Route index element={<TodayInterim />} />
        <Route path="activity" element={<ActivityInterim />} />
        <Route path="library" element={<SpacesPage />} />
        <Route path="library/homes" element={<SpacesPage />} />
        <Route path="library/archived" element={<SpacesPage />} />
        <Route path="search" element={<SearchPage />} />
        <Route path="c/:thread" element={<InboxPage />} />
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
        {/* People & agents (W9). Until then the administrators' list and page, so only for admins. */}
        <Route path="people" element={adminOnly}>
          <Route index element={<PrincipalsAdminPage />} />
          <Route path=":name" element={<PrincipalAdminPage />} />
        </Route>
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
        <Route path="inbox" element={<LegacyRedirect />} />
        <Route path="handoff" element={<LegacyRedirect />} />
        <Route path="feed" element={<LegacyRedirect />} />
        <Route path="proposals" element={PROPOSAL_REDIRECTS ? <LegacyRedirect /> : <ProposalsPage />} />
        <Route path="proposals/:id" element={PROPOSAL_REDIRECTS ? <ProposalRedirect /> : <ProposalPage />} />
        <Route path="s/:space/messages" element={<LegacyRedirect />} />
        <Route path="new-space" element={<LegacyRedirect />} />
        <Route path="admin" element={adminOnly}>
          <Route index element={<LegacyRedirect />} />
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

/** Today until W7: the Inbox, with the way to All activity in the top bar. */
function TodayInterim() {
  useTopBar(
    {
      crumbs: [{ label: tx.shell.today }],
      actions: (
        <ButtonLink to={routes.activity()} variant="quiet">
          {tx.shell.allActivity}
        </ButtonLink>
      ),
    },
    [],
  );
  return <InboxPage />;
}

/**
 * All activity until W9: the v0.4.1 feed. `kind=flagged` is the feed's `attention=1`; the feed reads it from the
 * address it is given, and its own filter changes write `attention=1` (accepted here as the same thing).
 */
function ActivityInterim() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  if (params.get('kind') !== 'flagged') return <FeedPage />;
  params.delete('kind');
  params.set('attention', '1');
  return (
    <Routes location={{ ...location, search: `?${params.toString()}` }}>
      <Route path="*" element={<FeedPage />} />
    </Routes>
  );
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
