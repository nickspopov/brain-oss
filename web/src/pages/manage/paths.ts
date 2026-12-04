// Addresses of Manage (spec §2.1). routes.manage (lib/routes.ts, W6) has the tasks; the administrators' list of agents
// and people and an agent's overview are W10's additions under /manage/agents (the old /admin/agents moved here; that
// address now leads to People & agents, lib/redirects.ts).
import { routes } from '../../lib/routes';

export type AgentTab = 'access' | 'connection' | 'advanced';

export const managePaths = {
  ...routes.manage,
  /** Agents and people: the list (agents by default; `people` = the People tab). */
  agents: (tab?: 'people') => (tab ? '/manage/agents?tab=people' : '/manage/agents'),
  /** An agent's or a person's administration: Overview (no tab), Access, Connection, Advanced. */
  agent: (name: string, tab?: AgentTab) => `/manage/agents/${encodeURIComponent(name)}${tab ? `/${tab}` : ''}`,
  access: (principal?: string) => (principal ? `/manage/access?principal=${encodeURIComponent(principal)}` : '/manage/access'),
};
