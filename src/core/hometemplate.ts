// Home-space template (contract 1.16): agent-<principal>, grants, home_space; see core/homespace.ts for path-less writes.
// Home spaces: one `agent-<principal>` space per agent principal (design §4.2). The template is applied in one
// transaction — space (messages off) with a starter AGENTS.md, an explicit `admin` grant for the principal, an
// `admin` grant for the group `curators`, and principals.home_space_id — so a failure leaves no half-made home.
import { getSpaceById } from '../store/spaces.js';
import type { PrincipalRow, SpaceRow } from '../store/types.js';
import { bumpAcl, HOME_SPACE_PREFIX } from './access/snapshot.js';
import { CURATORS_GROUP } from './bootstrap.js';
import type { Core } from './context.js';
import { createTemplateDocument } from './documents.js';
import { systemContext } from './janitor.js';
import { invalidInput, OpError } from './errors.js';
import { setGrant } from './grants.js';
import { findGroup } from './groups.js';
import { atLeast, contextForRow, roleAt, type AccessContext } from './guard.js';
import { isInboxSpace } from './handoff.js';
import { isValidName } from './names.js';
import { patchPrincipal } from './principals.js';
import { createSpace, findSpace } from './spaces.js';

/** Audit op of the starter AGENTS.md write (the calling operation keeps its own single row). */
const HOME_TEMPLATE_OP = 'home_space_template';

/** The shared space never is anyone's home. */
const SHARED_SPACE = 'shared';

export function homeSlugOf(principal: string): string {
  return `${HOME_SPACE_PREFIX}${principal}`;
}

/** Starter AGENTS.md of a home space (≤ 1 KB). */
export function homeAgentsMd(principal: string): string {
  return [
    `# ${homeSlugOf(principal)}`,
    '',
    `Home space of ${principal}. Access: ${principal} (admin), the group ${CURATORS_GROUP} (admin) and the owner. Nobody else.`,
    '',
    '## Layout',
    '',
    '- `unsorted/`: capture inbox. Path-less writes land in unsorted/. Curators sort it from the aggregated unsorted view.',
    '- Add the folders you keep for your work here (for example `notes/`, `recipes/`, `status.md`) and list them in this file.',
    '',
    '## Rules',
    '',
    '- Write only what you were asked to remember or what another agent will need; an answer is not knowledge.',
    '- Once a note in `unsorted/` has a place, move it there.',
    '',
  ].join('\n');
}

export interface HomeSpacePlan {
  principal: string;
  space: string;
  messages: false;
  agents_md: { path: 'AGENTS.md'; bytes: number };
  grants: { subject: { type: 'principal' | 'group'; name: string }; role: 'admin' }[];
  home_space: { from: string | null; to: string };
  /** Why applying would be refused; empty = it would apply. */
  conflicts: string[];
}

/** Agents only: externals, humans and the system principal never get a home. */
function requireHomeable(p: PrincipalRow): void {
  if (p.kind !== 'agent') throw invalidInput('principal', 'Home spaces are for agent principals, not humans or the system principal.');
  if (p.external === 1) throw invalidInput('principal', 'External agents do not get a home space.');
}

function homeSlugOfRow(core: Core, p: PrincipalRow): string | null {
  if (!p.home_space_id) return null;
  return getSpaceById(core.db, p.home_space_id)?.slug ?? null;
}

/** The exact plan for `principal`; changes nothing. Refuses non-agents and externals. */
export function planHomeSpace(core: Core, p: PrincipalRow): HomeSpacePlan {
  requireHomeable(p);
  const slug = homeSlugOf(p.name);
  const conflicts: string[] = [];
  if (!isValidName(slug)) conflicts.push(`${slug} is not a valid space slug (at most 63 characters).`);
  if (findSpace(core, slug)) conflicts.push(`space ${slug} already exists (no adoption: rename or remove it first).`);
  if (!findGroup(core, CURATORS_GROUP)) conflicts.push(`group ${CURATORS_GROUP} is missing.`);
  if (p.disabled_at !== null) conflicts.push(`${p.name} is disabled.`);
  const agentsMd = homeAgentsMd(p.name);
  return {
    principal: p.name,
    space: slug,
    messages: false,
    agents_md: { path: 'AGENTS.md', bytes: Buffer.byteLength(agentsMd, 'utf8') },
    grants: [
      { subject: { type: 'principal', name: p.name }, role: 'admin' },
      { subject: { type: 'group', name: CURATORS_GROUP }, role: 'admin' },
    ],
    home_space: { from: homeSlugOfRow(core, p), to: slug },
    conflicts,
  };
}

/**
 * Applies the template in one transaction. The starter AGENTS.md is written by the system principal (template
 * initializer, no general access for the caller); its audit row names the initiating admin and request_id.
 */
export function createHomeSpace(ctx: AccessContext, p: PrincipalRow, requestId: string | null): { plan: HomeSpacePlan; space: SpaceRow } {
  const core = ctx.core;
  const plan = planHomeSpace(core, p);
  if (plan.conflicts.length > 0) {
    const reason = findSpace(core, plan.space) ? 'space_exists' : 'home_space_refused';
    throw new OpError('conflict', { reason, conflicts: plan.conflicts }, `Home space not created: ${plan.conflicts.join(' ')}`);
  }
  const curators = findGroup(core, CURATORS_GROUP)!;
  try {
    return core.db
      .transaction(() => {
        const id = createSpace(core, { slug: plan.space, name: plan.space, description: `Home space of ${p.name}.`, inbox: false }, ctx.principal.id).id;
        setGrant(core, { spaceId: id, scope: 'space', subjectType: 'principal', subjectId: p.id, role: 'admin' }, ctx.principal.id);
        setGrant(core, { spaceId: id, scope: 'space', subjectType: 'group', subjectId: curators.id, role: 'admin' }, ctx.principal.id);
        const space = getSpaceById(core.db, id)!;
        // Authored by the system principal; the audit row names the admin who initiated it.
        createTemplateDocument(systemContext(core, HOME_TEMPLATE_OP), space, 'AGENTS.md', homeAgentsMd(p.name), 'Home space template', {
          template: 'home_space',
          principal: p.name,
          initiated_by: ctx.principal.name,
          request_id: requestId,
        });
        patchPrincipal(core, p.id, { home_space_id: id });
        return { plan, space: getSpaceById(core.db, id)! };
      })
      .immediate();
  } catch (err) {
    // The snapshot may have been rebuilt from rows the rollback removed.
    bumpAcl(core);
    throw err;
  }
}

/**
 * Validates a home space for `p` (its proposed state) and returns the space id, or null to clear. The space must
 * exist, be writable by the principal, and be neither `shared` nor an inbox (messages-on) space; an external
 * principal has no home. Changes nothing.
 */
export function homeSpaceIdFor(ctx: AccessContext, p: PrincipalRow, slug: string | null): string | null {
  if (slug === null) return null;
  if (p.external === 1) throw invalidInput('home_space', 'External agents have no home space.');
  const space = findSpace(ctx.core, slug);
  if (!space || (space.alias_of ?? null) !== null) throw invalidInput('home_space', 'No such space.');
  if (space.slug === SHARED_SPACE) throw invalidInput('home_space', 'shared is nobody\'s home space.');
  if (isInboxSpace(space)) throw invalidInput('home_space', 'A space with messages (inbox) cannot be a home space.');
  if (space.archived_at !== null) throw invalidInput('home_space', 'The space is archived.');
  const view = contextForRow(ctx.core, p);
  if (!atLeast(roleAt(view, space, 'unsorted/'), 'write')) throw invalidInput('home_space', `${p.name} cannot write in that space.`);
  return space.id;
}
