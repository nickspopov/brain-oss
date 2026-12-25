// People & agents (/people): groups, tags, filter and pills, what a non-admin is shown (no disabled state, no admin
// calls), and the agent / person page (/people/:name): hero, facts, the two equal blocks, tabs, Message.
import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';
import { tx } from '../src/i18n';
import { age } from '../src/pages/people/shared';

type Handler = (input: Record<string, unknown>) => unknown;
type Session = { name: string; kind: string; trust: string; role: string; admin: boolean };
const ALICE: Session = { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true };
const CAROL: Session = { name: 'carol', kind: 'human', trust: 'trusted', role: 'member', admin: false };
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function fakeServer(session: Session, ops: Record<string, Handler>) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  setFetch((async (url: string, init?: RequestInit) => {
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === '/api/v1/auth/session') return ok({ principal: session });
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = ops[op];
    if (!h) return fail(404, 'not_found');
    try {
      return ok(h(input));
    } catch (e) {
      const code = (e as Error).message;
      return fail(code === 'conflict' ? 409 : 404, code);
    }
  }) as unknown as typeof fetch);
  return { calls, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
}

function Where() {
  const l = useLocation();
  return <span hidden data-testid="location">{l.pathname + l.search}</span>;
}
const where = () => screen.getByTestId('location').textContent;

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const whoami = (v = '1.20') => () => ({ contract_version: v, server_version: 'x', principal: { id: 'P', name: 'alice', kind: 'human', trust: 'admin' }, spaces: [] });
const SPACES = [
  { slug: 'hive', name: 'Hive', description: '', role: 'write', review_mode: 'off', executable: false, inbox: true, protected_paths: [] },
  { slug: 'atlas', name: 'Atlas', description: '', role: 'write', review_mode: 'off', executable: false, inbox: true, protected_paths: [] },
  { slug: 'guestbox', name: 'Guest box', description: '', role: 'guest', review_mode: 'off', executable: false, inbox: true, protected_paths: [] },
];
const msg = (id: string, over: Record<string, unknown>) => ({
  id,
  space: 'hive',
  path: `handoff/x/${id}.md`,
  title: 'Subject',
  from: 'coder',
  to: 'alice',
  status: 'new',
  rev: 1,
  content_rev: 1,
  thread_id: id,
  reply_to: null,
  created_at: ago(2 * HOUR),
  changed_at: ago(2 * HOUR),
  age: '2h',
  received_rev: null,
  received_at: null,
  resolution: null,
  resolved_at: null,
  resolved_by: null,
  note: null,
  ...over,
});
const rev = (n: number, doc: { id: string; space: string; path: string; title: string }, over: Record<string, unknown> = {}) => ({
  rev: n,
  kind: 'update',
  author: { name: 'coder', kind: 'agent', trust: 'trusted' },
  via: 'mcp',
  message: '',
  created_at: ago(n * HOUR),
  size: 10,
  content_hash: 'h',
  purged: false,
  attention: false,
  doc,
  ...over,
});

afterEach(() => cleanup());

const RECIPIENTS = [
  { name: 'coder', display_name: 'Coder', external: false, manager: 'alice', owner_label: null, spaces: ['hive', 'atlas'], what_i_do: 'Implements code in Hive.' },
  { name: 'oskar-bot', display_name: 'Oskar’s assistant', external: true, manager: null, owner_label: 'Oskar Lind', spaces: ['hive'] },
  { name: 'bob', display_name: 'Bob', external: false, manager: null, owner_label: null, spaces: ['hive'] },
];
const PROFILES: Record<string, Record<string, unknown>> = {
  coder: { name: 'coder', display_name: 'Coder', kind: 'agent', what_i_do: 'Implements code in Hive.', contact: 'Message me in Hive.', manager: 'alice', external: false, active_today: true },
  'oskar-bot': { name: 'oskar-bot', display_name: 'Oskar’s assistant', kind: 'agent', what_i_do: null, contact: null, manager: null, external: true, active_today: false },
  bob: { name: 'bob', display_name: 'Bob', kind: 'human', what_i_do: 'Ops on weekends.', contact: null, manager: null, external: false, active_today: false },
  carol: { name: 'carol', display_name: 'Carol', kind: 'human', what_i_do: null, contact: null, manager: null, external: false, active_today: true },
};
const BACKLOG = { id: 'D1', space: 'hive', path: 'notes/backlog.md', title: 'Backlog' };
const baseOps = (me: string): Record<string, Handler> => ({
  whoami: whoami(),
  spaces: () => ({ spaces: SPACES }),
  handoff_recipients: () => ({ recipients: RECIPIENTS.filter((r) => r.name !== me) }),
  profile_get: (i) => {
    const p = PROFILES[(i.name as string | undefined) ?? me];
    if (!p) throw new Error('not_found');
    return { profile: p, self: !i.name };
  },
  handoff_inbox: () => ({
    box: 'all',
    principal: me,
    counts: {},
    more: false,
    messages: [
      msg('M1', { from: 'coder', to: me, title: 'Deploy 0.4.2 today?', snippet: 'CI is green.', created_at: ago(3 * DAY), changed_at: ago(3 * DAY) }),
      msg('M2', { from: 'oskar-bot', to: me, space: 'guestbox', title: 'Guest-space mail' }),
      msg('T1', { from: 'coder', to: 'bob', space: 'atlas', title: 'How did you run design round 2?', status: 'done', created_at: ago(2 * DAY), changed_at: ago(2 * DAY) }),
      msg('T2', { from: 'bob', to: 'coder', space: 'atlas', title: 'Re: How did you run design round 2?', thread_id: 'T1', reply_to: 'T1', status: 'done', snippet: 'Same screenshots.', created_at: ago(DAY), changed_at: ago(DAY) }),
    ],
  }),
  activity: () => ({ items: [rev(1, BACKLOG), rev(30, BACKLOG, { created_at: ago(30 * HOUR) })] }),
  proposal_list: () => ({ proposals: [] }),
});

describe('People & agents (/people)', () => {
  it('a person without the admin capability: groups from whom they can message, tags, no disabled group, no admin calls', async () => {
    const s = fakeServer(CAROL, baseOps('carol'));
    renderAt('/people');
    expect(await screen.findByRole('heading', { level: 1, name: 'People & agents' })).toBeTruthy();
    const agents = within(await screen.findByRole('list', { name: 'Agents · 1' }));
    const coder = agents.getByRole('link', { name: /Coder/ });
    expect(coder.getAttribute('href')).toBe('/people/coder');
    expect(within(coder).getByText('Implements code in Hive.')).toBeTruthy();
    const outside = within(screen.getByRole('list', { name: 'Outside agents · 1' }));
    expect(outside.getByText('outside')).toBeTruthy();
    expect(outside.getByText('Agent of Oskar Lind, outside this Brain · messages only')).toBeTruthy();
    const people = within(screen.getByRole('list', { name: 'People · 2' }));
    expect(people.getByText('you')).toBeTruthy();
    expect(people.getByRole('link', { name: /Bob/ }).getAttribute('href')).toBe('/people/bob');
    expect(screen.queryByRole('list', { name: /^Disabled/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Connect an agent/ })).toBeNull();
    expect(s.calls.some((c) => c.op.startsWith('admin_'))).toBe(false);
    // The open message from Coder waits on Carol; Guest-space mail (Oskar's) does not count.
    await waitFor(() => expect(within(coder).getByText(/^Waits for your answer · 3 d$/)).toBeTruthy());
    expect(outside.queryByText(/Waits for/)).toBeNull();
    // The sidebar shows People & agents to everyone.
    const nav = within(screen.getByRole('complementary', { name: 'Navigation' }));
    expect(nav.getByRole('link', { name: 'People & agents' }).getAttribute('aria-current')).toBe('page');
  });

  it('who waits for the viewer, and for how long, keeps its place on a narrow screen', async () => {
    fakeServer(CAROL, baseOps('carol'));
    renderAt('/people');
    const coder = within(await screen.findByRole('list', { name: 'Agents · 1' })).getByRole('link', { name: /Coder/ });
    const waits = await within(coder).findByText('Waits for your answer · 3 d');
    expect(coder.classList.contains('waits')).toBe(true);
    expect(screen.getByRole('link', { name: /Bob/ }).classList.contains('waits')).toBe(false);
    // The rule that hides the last column below 1100 px is followed by the one that keeps it for `waits`.
    const css = fs.readFileSync(path.resolve(import.meta.dirname, '../src/ui/ui.css'), 'utf8');
    expect(waits.parentElement!.className).toContain('last');
    expect(css).toMatch(/\.pl \.last\{display:none\}\s*\.pl\.waits \.last\{display:block;/);
    expect(css.match(/\.pl[^{}]*\.last\{display:none\}/g)).toHaveLength(1);
  });

  it('several open messages from one sender: how many and since when', () => {
    expect(tx.people.list.waitsMany(3, age(Date.now() - 2 * HOUR))).toBe('Waits for 3 answers from you · 2 h');
  });

  it('the filter and the pills narrow the list; “Waiting for you” lives in the address', async () => {
    fakeServer(CAROL, baseOps('carol'));
    renderAt('/people');
    await screen.findByRole('list', { name: 'Agents · 1' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter people and agents' }), { target: { value: 'weekends' } });
    expect(screen.queryByRole('list', { name: /^Agents/ })).toBeNull();
    expect(within(screen.getByRole('list', { name: 'People · 1' })).getByText('Bob')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter people and agents' }), { target: { value: 'nobody-at-all' } });
    expect(screen.getByText('No one matches ‘nobody-at-all’.')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter people and agents' }), { target: { value: '' } });
    const pills = within(screen.getByRole('group', { name: 'Show' }));
    await waitFor(() => expect(pills.getByRole('button', { name: /Waiting for you\s*1/ })).toBeTruthy());
    fireEvent.click(pills.getByRole('button', { name: /Waiting for you/ }));
    expect(where()).toBe('/people?show=waiting');
    expect(within(screen.getByRole('list', { name: 'Agents · 1' })).getByText('Coder')).toBeTruthy();
    expect(screen.queryByRole('list', { name: /^People/ })).toBeNull();
  });

  it('an admin: everyone incl. disabled (tagged, greyed), last seen, and Connect an agent', async () => {
    const ops = baseOps('alice');
    ops.admin_principal_list = () => ({
      principals: [
        { id: '1', name: 'alice', display_name: 'Alice', kind: 'human', role: 'superadmin', trust: 'admin', admin: true, owner: null, harness: null, disabled: false, disabled_at: null, created_at: '', last_seen: ago(MIN / 2) },
        { id: '2', name: 'coder', display_name: 'Coder', kind: 'agent', role: 'member', trust: 'trusted', admin: false, owner: 'alice', harness: 'codex', disabled: false, disabled_at: null, created_at: '', what_i_do: 'Implements code in Hive.', last_seen: ago(2 * MIN), home_space: 'agent-coder' },
        { id: '3', name: 'old-indexer', display_name: 'Old indexer', kind: 'agent', role: 'member', trust: 'limited', admin: false, owner: 'alice', harness: null, disabled: true, disabled_at: '2026-11-21T10:00:00.000Z', created_at: '', last_seen: null },
        { id: '4', name: 'system', display_name: 'system', kind: 'system', role: 'member', trust: 'admin', admin: false, owner: null, harness: null, disabled: false, disabled_at: null, created_at: '' },
      ],
    });
    fakeServer(ALICE, ops);
    renderAt('/people');
    const disabled = within(await screen.findByRole('list', { name: 'Disabled · 1' }));
    const row = disabled.getByRole('link', { name: /Old indexer/ });
    expect(row.className).toContain('off');
    expect(within(row).getByText('disabled')).toBeTruthy();
    expect(within(row).getByText(/^Disabled on /)).toBeTruthy();
    const agents = within(screen.getByRole('list', { name: 'Agents · 1' }));
    expect(within(agents.getByRole('link', { name: /Coder/ })).getByText('2 min ago')).toBeTruthy();
    expect(screen.queryByText('system')).toBeNull();
    expect(screen.getByRole('link', { name: /Connect an agent/ }).getAttribute('href')).toBe('/manage/connect');
  });
});

describe('the agent / person page (/people/:name)', () => {
  it('hero, the Writes-in fact, Conversations | Recent work side by side, links to all of each', async () => {
    fakeServer(CAROL, baseOps('carol'));
    renderAt('/people/coder');
    expect(await screen.findByRole('heading', { level: 1, name: 'Coder' })).toBeTruthy();
    expect(screen.getByText('coder')).toBeTruthy();
    expect(screen.getByText('Managed by alice')).toBeTruthy();
    expect(screen.getByText('Active today')).toBeTruthy();
    expect(screen.getByText('Implements code in Hive.')).toBeTruthy();
    expect(screen.getByText(/^Reach: Message me in Hive\.$/)).toBeTruthy();
    // Facts: a non-admin sees Writes in, never Home or Connection.
    expect(await screen.findByText('Writes in · last 30 days')).toBeTruthy();
    expect(await screen.findByText('Hive · 2 edits')).toBeTruthy();
    expect(screen.queryByText('Home')).toBeNull();
    expect(screen.queryByText('Connection')).toBeNull();
    // Conversations: the thread with Bob (both messages done → closed), link to the thread.
    const convs = within(await screen.findByRole('list', { name: 'Conversations' }));
    const row = convs.getByRole('link', { name: /How did you run design round 2\?/ });
    expect(row.getAttribute('href')).toBe('/c/T1');
    expect(within(row).getByText(/2 messages · Atlas · closed/)).toBeTruthy();
    // In the pane's header (desktop) and under the list (tabs below 1100 px): both lead to all conversations.
    expect(screen.getAllByRole('link', { name: /All conversations/ }).map((a) => a.getAttribute('href'))).toEqual(['/people/coder/conversations', '/people/coder/conversations']);
    // Recent work: Coder's edits, the actor implied (\"Edited Backlog in Hive\"), all activity filtered by Coder.
    const work = await screen.findAllByText(/^Edited /);
    expect(work.length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Backlog' })[0]!.getAttribute('href')).toBe('/s/hive/d/notes/backlog.md');
    expect(screen.getAllByRole('link', { name: /All activity/ }).map((a) => a.getAttribute('href'))).toEqual(['/activity?author=coder', '/activity?author=coder']);
    // Below 1100 px the two blocks are tabs; the choice is in the address (?tab=work).
    const tabs = within(screen.getByRole('group', { name: 'Conversations and recent work' }));
    expect(tabs.getByRole('button', { name: 'Conversations' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(tabs.getByRole('button', { name: 'Recent work' }));
    expect(where()).toBe('/people/coder?tab=work');
    expect(tabs.getByRole('button', { name: 'Recent work' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('?tab=work opens on Recent work', async () => {
    fakeServer(CAROL, baseOps('carol'));
    renderAt('/people/coder?tab=work');
    const tabs = within(await screen.findByRole('group', { name: 'Conversations and recent work' }));
    expect(tabs.getByRole('button', { name: 'Recent work' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('with contract 1.22: conversations({participant}) and digest({author}) feed the two blocks; mail is never routine', async () => {
    const ops = baseOps('carol');
    ops.whoami = whoami('1.22');
    ops.conversations = () => ({
      threads: [
        { thread_id: 'W1', title: 'Webhook retries in the onboarding spec', space: 'hive', participants: ['ferry-bot', 'coder'], count: 1, last_at: NOW - 4 * DAY, last_from: 'ferry-bot', snippet: 'Can you check?', state: 'waiting', waiting_on: 'coder', waiting_since: NOW - 4 * DAY, related: [], related_more: 0 },
      ],
    });
    ops.digest = (i) => ({
      days: [
        {
          date: '2026-12-01',
          events: [
            { id: 'e1', actor: { name: 'coder' }, verb: 'mail.thread', objects: [{ kind: 'message', id: 'X1', title: 'How did you run design round 2?', space: 'atlas' }], objects_more: 0, space: 'atlas', count: 4, first_at: NOW - 2 * HOUR, last_at: NOW - HOUR, routine: false, flagged: false, note: { code: 'mail.thread', args: ['4', '4', String(NOW - HOUR)] } },
          ],
        },
      ],
      ...(i.author ? { totals: { by_space: [{ space: 'hive', edits: 35 }, { space: 'shared', edits: 1 }], by_space_more: 0, sent: 4, received: 4 } } : {}),
    });
    const s = fakeServer(CAROL, ops);
    renderAt('/people/coder');
    const convs = within(await screen.findByRole('list', { name: 'Conversations' }));
    expect(convs.getByText(/^not answered · 4 d$/)).toBeTruthy();
    expect(convs.getByRole('link', { name: /Webhook retries/ }).getAttribute('href')).toBe('/c/W1');
    expect(await screen.findByText('Hive · 35 edits')).toBeTruthy();
    expect(screen.getByText(/4 messages sent, 4 received, until/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How did you run design round 2?' }).getAttribute('href')).toBe('/c/X1');
    expect(s.of('conversations')[0]).toMatchObject({ participant: 'coder', state: 'all' });
    expect(s.of('digest').every((i) => i.author === 'coder' && typeof i.tz === 'string')).toBe(true);
    expect(s.calls.some((c) => c.op === 'handoff_inbox' && c.input.box === 'all')).toBe(false);
  });

  // 0.5.0 acceptance: /admin/agents/coder → /people/coder where only team-coder exists showed a heading “coder” and
  // fired admin_token_list (404). A principal that does not exist is a not-found state, with no admin calls for it.
  it('an unknown principal: not found, no heading or actions for it, no admin call about it', async () => {
    const ops = baseOps('alice');
    ops.admin_principal_list = () => ({
      principals: [
        { id: '1', name: 'alice', display_name: 'Alice', kind: 'human', role: 'superadmin', trust: 'admin', admin: true, owner: null, harness: null, disabled: false, disabled_at: null, created_at: '' },
        { id: '2', name: 'team-coder', display_name: 'Coder', kind: 'agent', role: 'member', trust: 'trusted', admin: false, owner: 'alice', harness: 'codex', disabled: false, disabled_at: null, created_at: '', home_space: 'agent-coder' },
      ],
    });
    ops.admin_token_list = () => ({ tokens: [] });
    const s = fakeServer(ALICE, ops);
    renderAt('/people/coder');
    expect(await screen.findByText('Not found.')).toBeTruthy();
    await waitFor(() => expect(s.of('admin_principal_list').length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('heading', { level: 1, name: 'coder' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Manage agent|Access/ })).toBeNull();
    // Only the lookup itself (the principal list, the people list) is an admin call; nothing about “coder”.
    expect(s.calls.filter((c) => c.op.startsWith('admin_') && c.op !== 'admin_principal_list').map((c) => c.op)).toEqual([]);
    expect(s.calls.some((c) => c.input.name === 'coder' && c.op.startsWith('admin_'))).toBe(false);
  });

  // 0.5.0 acceptance: the agent page showed `Coder: Brain **v0.5.0** is deployed…` — previews are plain text.
  it('a conversation preview shows its markdown as plain text', async () => {
    const ops = baseOps('carol');
    ops.whoami = whoami('1.22');
    ops.conversations = () => ({
      threads: [
        { thread_id: 'W2', title: 'Release', space: 'hive', participants: ['coder', 'carol'], count: 1, last_at: NOW - HOUR, last_from: 'coder', snippet: 'Brain **v0.5.0** is deployed, see [the notes](notes/r.md) and `npm run ci`', state: 'open', related: [], related_more: 0 },
      ],
    });
    ops.digest = () => ({ days: [] });
    fakeServer(CAROL, ops);
    renderAt('/people/coder');
    const convs = within(await screen.findByRole('list', { name: 'Conversations' }));
    const row = convs.getByRole('link', { name: /Release/ });
    expect(row.textContent).toMatch(/: Brain v0\.5\.0 is deployed, see the notes and npm run ci/);
    expect(row.textContent).not.toMatch(/\*\*|\]\(|`/);
  });

  it('a server at 1.20 is never probed for conversations, even one that would answer it: both blocks use the 1.20 fallback', async () => {
    const ops = baseOps('carol');
    ops.conversations = (i) => ({
      threads:
        i.participant === 'coder'
          ? [{ thread_id: 'W1', title: 'Webhook retries in the onboarding spec', space: 'hive', participants: ['ferry-bot', 'coder'], count: 1, last_at: new Date(NOW - 4 * DAY).toISOString(), last_from: 'ferry-bot', snippet: 'Can you check?', state: 'waiting', waiting_on: 'coder', waiting_since: new Date(NOW - 4 * DAY).toISOString(), related: [], related_more: 0 }]
          : [],
    });
    const s = fakeServer(CAROL, ops);
    renderAt('/people/coder');
    const convs = within(await screen.findByRole('list', { name: 'Conversations' }));
    // The fallback's thread (from handoff_inbox box all) is there; the op the version does not promise is not asked.
    expect(convs.getByRole('link', { name: /How did you run design round 2\?/ }).getAttribute('href')).toBe('/c/T1');
    expect(convs.queryByRole('link', { name: /Webhook retries/ })).toBeNull();
    expect(s.of('conversations')).toEqual([]);
    expect(s.calls.some((c) => c.op === 'handoff_inbox' && c.input.box === 'all')).toBe(true);
    // `digest` is not on such a server (contract < 1.22): never called; Recent work comes from the 1.20 ops (activity,
    // and the listed mail for mail events).
    expect((await screen.findAllByText(/^Edited /)).length).toBeGreaterThan(0);
    expect(s.of('digest')).toEqual([]);
    expect(s.of('activity').length).toBeGreaterThan(0);
  });

  it('an admin sees Home and Connection; a disabled agent says so and offers no Message', async () => {
    const ops = baseOps('alice');
    const principals = [
      { id: '2', name: 'coder', display_name: 'Coder', kind: 'agent', role: 'member', trust: 'trusted', admin: false, owner: 'alice', harness: 'codex', disabled: false, disabled_at: null, created_at: '', last_seen: ago(2 * MIN), home_space: 'agent-coder' },
      { id: '3', name: 'old-indexer', display_name: 'Old indexer', kind: 'agent', role: 'member', trust: 'limited', admin: false, owner: 'alice', harness: null, disabled: true, disabled_at: '2026-11-21T10:00:00.000Z', created_at: '', last_seen: null },
    ];
    ops.admin_principal_list = () => ({ principals });
    ops.admin_profile_get = (i) => ({ profile: { ...PROFILES.coder, name: i.name, harness: 'codex', last_seen: null, updated_at: null, disabled: i.name === 'old-indexer' }, cards: [], conflict: false });
    ops.admin_token_list = () => ({ tokens: [{ id: 'TK', principal: 'coder', prefix: 'brn_x', label: 'laptop', created_at: ago(DAY), expires_at: new Date(NOW + 59 * DAY + HOUR).toISOString(), revoked: false, revoked_at: null, last_used_at: ago(2 * MIN), last_used_ip: null }] });
    ops.admin_agent_connection = () => ({ principal: 'coder', token: { id: 'TK', prefix: 'brn_x', revoked: false, expired: false }, connected: true, last_contact_at: ago(2 * MIN), sees: [], not_sees: null });
    ops.curation_unsorted_list = () => ({ items: [], spaces: [{ space: 'agent-coder', count: 3, oldest: { age_days: 21, created_at: ago(21 * DAY) } }], totals: { items: 3, older_than_14d: 1 } });
    fakeServer(ALICE, ops);
    renderAt('/people/coder');
    expect(await screen.findByText('3 notes to sort')).toBeTruthy();
    const home = within(screen.getByText('Home').closest('.fact') as HTMLElement);
    expect(home.getByRole('link', { name: /^Open/ }).getAttribute('href')).toBe('/s/agent-coder');
    expect(home.getByText(/^oldest 21 d/)).toBeTruthy();
    expect(await screen.findByText('Last call 2 min ago')).toBeTruthy();
    const conn = within(screen.getByText('Connection').closest('.fact') as HTMLElement);
    expect(conn.getByText(/^codex · token (59|60) days left$/)).toBeTruthy();
    expect(conn.getByRole('link', { name: /^Manage/ }).getAttribute('href')).toBe('/manage/agents/coder/connection');
    // Writes in links to the agent's access for an admin.
    const writes = within(screen.getByText('Writes in · last 30 days').closest('.fact') as HTMLElement);
    expect(writes.getByRole('link', { name: /^Access/ }).getAttribute('href')).toBe('/manage/agents/coder/access');
    cleanup();
    fakeServer(ALICE, ops);
    renderAt('/people/old-indexer');
    expect(await screen.findByText('Disabled on 21 Nov')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Message / })).toBeNull();
  });

  it('“Message Coder” starts a new conversation (handoff_send with a request_id) and opens it', async () => {
    const ops = baseOps('carol');
    ops.handoff_send = (i) => ({ message: msg('N1', { from: 'carol', to: i.to, title: i.title, thread_id: 'N1' }), doc: {} });
    const s = fakeServer(CAROL, ops);
    renderAt('/people/coder');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Message Coder' }))[0]!);
    const form = within(screen.getByRole('form', { name: 'Message Coder' }));
    expect(form.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(form.getByLabelText('Subject'), { target: { value: 'Quick question' } });
    fireEvent.change(form.getByLabelText('Message'), { target: { value: 'Is the tour green?' } });
    fireEvent.change(form.getByLabelText('Space'), { target: { value: 'atlas' } });
    fireEvent.click(form.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(where()).toBe('/c/N1'));
    const sent = s.of('handoff_send')[0]!;
    expect(sent).toMatchObject({ to: 'coder', title: 'Quick question', body: 'Is the tour green?', space: 'atlas' });
    expect(typeof sent.request_id).toBe('string');
    expect(sent).not.toHaveProperty('options');
  });

  it('/people/:name/conversations lists every visible thread with a state filter in the address', async () => {
    fakeServer(CAROL, baseOps('carol'));
    renderAt('/people/coder/conversations');
    expect(await screen.findByRole('heading', { level: 1, name: 'Conversations of Coder' })).toBeTruthy();
    const list = within(await screen.findByRole('list', { name: 'Conversations' }));
    expect(list.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/c/T1', '/c/M1']);
    fireEvent.click(within(screen.getByRole('group', { name: 'Conversation filters' })).getByRole('button', { name: 'Closed' }));
    expect(where()).toBe('/people/coder/conversations?state=closed');
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Conversations' })).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/c/T1']));
  });
});
