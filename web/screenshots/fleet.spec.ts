// Screenshot tour on the fleet seed: the owner's main screens, one PNG per screen and project
// (desktop/phone × light/dark). Full page up to four screens high. A failing step is recorded in INDEX.md
// and the tour goes on; the run fails at the end listing the steps that did not make it.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

interface State {
  origin: string;
  present: number;
  users: Record<string, string>;
}
const state = (): State => JSON.parse(fs.readFileSync(process.env.SHOTS_STATE ?? '', 'utf8')) as State;
const OUT = process.env.SHOTS_OUT ?? path.resolve(import.meta.dirname, '..', '..', 'artifacts', 'screenshots-fleet');
const MAX_SCREENS = 4;

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Loading the editor…', { exact: true })).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(150);
}

interface Entry {
  file: string;
  route: string;
  description: string;
}

async function shot(page: Page, info: TestInfo, entries: Entry[], name: string, description: string): Promise<void> {
  await settle(page);
  const file = `${String(entries.length + 1).padStart(2, '0')}-${name}.png`;
  await page.mouse.move(0, 0);
  // <main> scrolls inside a one-screen layout: grow the viewport by the largest inner overflow (capped).
  const base = page.viewportSize() ?? { width: 1440, height: 900 };
  const extra = await page.evaluate(() => {
    let max = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && el.clientHeight > 0 && el.id !== 'sidebar') max = Math.max(max, el.scrollHeight - el.clientHeight);
    }
    return max;
  });
  if (extra > 0) {
    await page.setViewportSize({ width: base.width, height: Math.min(base.height + extra, base.height * MAX_SCREENS) });
    await page.waitForTimeout(150);
  }
  await page.screenshot({ path: path.join(OUT, info.project.name, file), animations: 'disabled', caret: 'hide' });
  if (extra > 0) await page.setViewportSize(base);
  const u = new URL(page.url());
  entries.push({ file, route: decodeURIComponent(u.pathname + u.search), description });
}

const doc = (space: string, p: string) => `/s/${space}/d/${p}`;
const FERRY_SPEC = 'specs/payments/stripe-connect/onboarding-flow-for-marketplace-sellers-v3.md';

test('owner tour', async ({ page }, info) => {
  const dir = path.join(OUT, info.project.name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const entries: Entry[] = [];
  const failures: string[] = [];
  const phone = info.project.name.startsWith('phone');
  const step = async (name: string, description: string, fn?: () => Promise<void>, url?: string): Promise<void> => {
    try {
      await test.step(name, async () => {
        if (url) await page.goto(url);
        if (fn) {
          await settle(page);
          await fn();
        }
        await shot(page, info, entries, name, description);
      });
    } catch (e) {
      failures.push(`${name}: ${(e as Error).message.split('\n')[0]}`);
    }
  };
  const visit = (url: string, name: string, description: string) => step(name, description, undefined, url);

  await page.clock.install({ time: state().present });
  await page.goto('/login');
  await page.getByLabel('Name').fill('alex');
  await page.getByLabel('Password').fill(state().users.alex ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: /^Account menu/ })).toBeVisible();

  await visit('/', 'home', 'Home (index route): the spaces list.');
  if (phone) await step('nav-drawer', 'Phone: the navigation drawer (☰) open.', async () => void (await page.getByRole('button', { name: 'Menu' }).first().click()), '/');
  await visit('/inbox', 'inbox', 'Inbox: mail to the owner.');
  await step('inbox-thread-ru', 'Inbox: a Russian message from steward opened.', async () => {
    await page.getByRole('button', { name: /Отменить второй стриминговый/ }).first().click();
  }, '/inbox');
  await step('inbox-new-message', 'Inbox → New message: the To picker.', async () => {
    await page.getByRole('button', { name: 'New message' }).click();
    await page.getByRole('combobox', { name: 'To' }).fill('co');
  }, '/inbox');
  await visit('/s/proj-hive', 'space-project', 'A project space (Hive) with messages on.');
  await visit('/s/proj-atlas/messages', 'space-messages', 'Atlas → Messages: every conversation in the space.');
  await step('space-thread-7', 'Atlas → Messages: the 7-message thread coder ↔ atlas-lead.', async () => {
    await page.getByRole('button', { name: /How did you run design round 2/ }).first().click();
  }, '/s/proj-atlas/messages');
  await visit('/s/agent-steward', 'agent-home', 'An agent home (agent-steward) with unsorted/ notes, some older than 14 days.');
  await visit(doc('proj-atlas', 'round-2/retro-2026-11-28.md'), 'doc-russian', 'A long Russian document with headings and a table.');
  await visit(doc('proj-hive', 'notes/metric-c-2026-12-02-after-d-lean.md'), 'doc-long-path', 'English doc with a long path, tables and a code block.');
  await visit(doc('proj-ferry', FERRY_SPEC), 'doc-very-long-path', 'A spec 4 folders deep with a 60-character file name.');
  await visit(doc('proj-hive', 'architecture/overview.md'), 'doc-code', 'Document with diagrams in code blocks and a table.');
  await visit('/s/proj-hive/history/backlog.md', 'history-40', 'History of a document with 40 revisions.');
  await step('history-diff', 'History: “What changed” of revision 20 (the compare box at the top shows it).', async () => {
    await page.getByRole('button', { name: 'What changed' }).nth(20).click();
  }, '/s/proj-hive/history/backlog.md');
  await visit('/s/proj-atlas/edit/round-2/retro-2026-11-28.md', 'editor', 'Editor on the Russian document.');
  await visit('/feed', 'feed', 'Activity feed.');
  await visit('/feed?attention=1', 'feed-attention', 'Activity feed: needs attention.');
  await visit('/proposals', 'proposals', 'Proposals: three open.');
  await step('proposal-detail', 'A proposal with its diff (long path).', async () => {
    await page.locator('main a[href^="/proposals/"]').filter({ hasText: /onboarding/ }).first().click();
  }, '/proposals');
  await visit('/search?q=payout', 'search', 'Search “payout” across spaces.');
  await visit('/admin/agents', 'agents', 'People & agents: the agents list.');
  await visit('/admin/agents/coder', 'agent-page', 'An agent’s page (coder): overview.');
  await visit('/admin/agents/coder/access', 'agent-access', 'An agent’s page → Access.');
  await visit('/admin/agents/ext-oskar-agent', 'agent-external', 'The external agent.');
  await visit('/admin/agents/old-indexer', 'agent-disabled', 'The disabled agent.');
  await visit('/admin/groups', 'groups', 'Groups.');
  await visit('/admin/audit', 'audit', 'Audit: newest rows (the owner’s own page loads in this tour come first).');
  await visit('/admin/audit?principal=coder', 'audit-by-agent', 'Audit filtered by principal: “what did coder do”.');
  await visit('/s/proj-hive/members', 'space-members', 'Space → Members.');
  await visit('/s/proj-hive/settings', 'space-settings', 'Space → Settings.');
  await visit('/admin/settings', 'admin-settings', 'Administration → Settings (archived spaces).');

  const lines = [
    `# Fleet tour — ${info.project.name}`,
    '',
    'Generated by `npm run screenshots:fleet` (scripts/fleet-server.ts + web/screenshots/fleet.spec.ts). Signed in as alex',
    `(superadmin), clock 2026-12-03 10:00 UTC, Europe/Madrid. Full page up to ${MAX_SCREENS} screens high, @2x.`,
    '',
    '| # | File | Route | What it shows |',
    '| --- | --- | --- | --- |',
    ...entries.map((e, i) => `| ${i + 1} | [${e.file}](${e.file}) | \`${e.route}\` | ${e.description} |`),
    '',
    ...(failures.length ? ['## Steps that failed', '', ...failures.map((f) => `- ${f}`), ''] : []),
  ];
  fs.writeFileSync(path.join(dir, 'INDEX.md'), lines.join('\n'));
  expect(failures, 'tour steps that failed').toEqual([]);
});
