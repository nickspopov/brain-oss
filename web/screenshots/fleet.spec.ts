// Screenshot tour on the fleet seed: the owner's main screens, one PNG per screen and project
// (desktop/phone × light/dark). Full page up to four screens high. A failing step is recorded in INDEX.md
// and the tour goes on; the run fails at the end listing the steps that did not make it.
// Every screen also goes through the overflow probe (overflow-probe.js, spec §5.2/§5.3) at the project's width
// (1440 desktop, 390 phone) and, on desktop, again at 1000. Failures (P/X/B/W/T/O/V) and policy truncations (E/C)
// go into INDEX.md and probe-report.txt; with SHOTS_PROBE=fail (the default) any failure fails the run.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

interface State {
  origin: string;
  present: number;
  users: Record<string, string>;
}
const state = (): State => JSON.parse(fs.readFileSync(process.env.SHOTS_STATE_FILE ?? '', 'utf8')) as State;
const OUT = process.env.SHOTS_OUT ?? path.resolve(import.meta.dirname, '..', '..', 'artifacts', 'screenshots-fleet');
const MAX_SCREENS = 4;
const QUIET = process.env.SHOTS_STATE === 'quiet';
const PROBE_MODE = process.env.SHOTS_PROBE ?? 'fail';
const PROBE_FILE = path.join(import.meta.dirname, 'overflow-probe.js');
/** Extra widths probed on desktop projects besides the project's own (spec §5.3: 1440, 1000 and 390). */
const DESKTOP_EXTRA_WIDTHS = [1000];

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Loading the editor…', { exact: true })).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(150);
}

interface ProbeRun {
  width: number;
  bad: string[];
  info: string[];
}
interface Entry {
  file: string;
  route: string;
  description: string;
  probe: ProbeRun[];
}

/** Runs the probe on the settled page (the init script defines window.__probeRun). */
async function probeNow(page: Page): Promise<ProbeRun> {
  const r = await page.evaluate(() => {
    const w = window as unknown as { __probeRun?: () => { w: number; bad: string[]; info: string[] } };
    if (!w.__probeRun) throw new Error('overflow probe not loaded');
    return w.__probeRun();
  });
  return { width: r.w, bad: r.bad, info: r.info };
}

/** The probe at the current viewport and, on desktop, at each extra width (the viewport is restored afterwards). */
async function probeScreen(page: Page, phone: boolean): Promise<ProbeRun[]> {
  if (PROBE_MODE === 'off') return [];
  const runs = [await probeNow(page)];
  if (phone) return runs;
  const base = page.viewportSize() ?? { width: 1440, height: 900 };
  try {
    for (const width of DESKTOP_EXTRA_WIDTHS) {
      await page.setViewportSize({ width, height: base.height });
      await page.waitForTimeout(200);
      runs.push(await probeNow(page));
    }
  } finally {
    await page.setViewportSize(base);
  }
  return runs;
}

/** Identical lines of one run counted once: "line (×n)". */
function tally(lines: string[]): string[] {
  const n = new Map<string, number>();
  for (const l of lines) n.set(l, (n.get(l) ?? 0) + 1);
  return [...n].map(([l, k]) => (k > 1 ? `${l} (×${k})` : l));
}
const mdCell = (t: string): string => t.replace(/\|/g, '\\|').replace(/`/g, "'");

async function shot(page: Page, info: TestInfo, entries: Entry[], name: string, description: string, phone: boolean): Promise<void> {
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
  await page.screenshot({ path: path.join(OUT, folder(info), file), animations: 'disabled', caret: 'hide' });
  if (extra > 0) {
    await page.setViewportSize(base);
    await page.waitForTimeout(150);
  }
  const probe = await probeScreen(page, phone);
  const u = new URL(page.url());
  entries.push({ file, route: decodeURIComponent(u.pathname + u.search), description, probe });
}

const folder = (info: TestInfo): string => (QUIET ? `quiet-${info.project.name}` : info.project.name);

const doc = (space: string, p: string) => `/s/${space}/d/${p}`;
const FERRY_SPEC = 'specs/payments/stripe-connect/onboarding-flow-for-marketplace-sellers-v3.md';

test('owner tour', async ({ page }, info) => {
  const dir = path.join(OUT, folder(info));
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
        await shot(page, info, entries, name, description, phone);
      });
    } catch (e) {
      failures.push(`${name}: ${(e as Error).message.split('\n')[0]}`);
    }
  };
  const visit = (url: string, name: string, description: string) => step(name, description, undefined, url);

  if (PROBE_MODE !== 'off') {
    // The tour calls the probe itself once a screen has settled; the probe's own run on `load` is skipped.
    await page.addInitScript(() => void ((window as unknown as { __probeManual: boolean }).__probeManual = true));
    await page.addInitScript({ path: PROBE_FILE });
  }
  await page.clock.install({ time: state().present });
  await page.goto('/login');
  await page.getByLabel('Name').fill('alex');
  await page.getByLabel('Password').fill(state().users.alex ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: /^Account menu/ })).toBeVisible();

  if (QUIET) {
    // Quiet-state seed (SHOTS_STATE=quiet): the owner has answered every message, decided every proposal and sorted
    // the old notes. The screens where that shows; Today's quiet state joins with W7.
    await visit('/', 'home', 'Today, quiet state (W7): nothing waits; handled this week, Since …, the rail.');
    await visit('/inbox', 'inbox', 'Inbox, quiet seed: nothing open for the owner.');
    await visit('/proposals', 'proposals', 'Old /proposals → Today’s proposals (/?only=proposals), quiet seed: none open.');
    await visit('/feed', 'feed', 'Old /feed → All activity (W9), quiet seed.');
    await visit('/s/agent-steward', 'agent-home', 'An agent home (agent-steward), quiet seed: old notes sorted out of unsorted/.');
  } else {
    await visit('/', 'home', 'Today (W7): the waiting list, Since your last visit, Changed documents, Agent activity.');
    // W7 (for W11): Today's reply composer open under the first message row, and the j/k selection.
    await step('today-reply', 'Today: Reply open under the first message (Suggestions + Composer).', async () => {
      await page.locator('main ul[aria-label="Waiting for you"] > li.w').first().getByRole('button', { name: 'Reply' }).click();
      await page.getByRole('textbox', { name: /^Reply to / }).fill('Go ahead at 12:00. Post the changelog link when it is live.');
    }, '/');
    // W8 (Library): the list with Agent homes collapsed, then expanded (/library/homes).
    await visit('/library', 'library', 'Library: the space list, Agent homes and Archived collapsed (no pins before space_pin); the sidebar groups the homes into a collapsed Agent homes row too.');
    await visit('/library/homes', 'library-homes', 'Library with Agent homes expanded: each home with its notes to sort.');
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
    await step('history-diff', 'History: an earlier week unfolded, one of its revisions selected and Restore it… asking (W8 panel).', async () => {
      const panel = page.getByRole('complementary', { name: 'History' });
      await panel.locator('.wk').first().click();
      await panel.locator('.rev > button').last().click();
      await panel.getByRole('button', { name: 'Restore it…' }).click();
    }, '/s/proj-hive/history/backlog.md');
    await visit('/s/proj-hive/history/backlog.md?since=37', 'history-since', 'History from the read mark: what changed since revision 37 (W8, ?since=).');
    await visit('/s/proj-atlas/edit/round-2/retro-2026-11-28.md', 'editor', 'Editor on the Russian document.');
    // W9 (for W11): /feed is All activity now (/activity); attention=1 is kind=flagged.
    await visit('/feed', 'feed', 'Old /feed → All activity (W9): days of sentences, routine folded.');
    await visit('/feed?attention=1', 'feed-attention', 'Old /feed?attention=1 → All activity, kind=flagged (W9).');
    // W7 (for W11): /proposals is Today's proposals now; a proposal opens from its row's “Open document”.
    await visit('/proposals', 'proposals', 'Old /proposals → Today’s proposals (/?only=proposals): the open ones, decided in place.');
    await step('proposal-detail', 'A proposal with its diff (long path), from Today’s “Open document”.', async () => {
      await page.locator('main li.w').filter({ hasText: /onboarding/i }).first().getByRole('link', { name: 'Open document' }).click();
    }, '/proposals');
    await visit('/proposals?status=accepted', 'proposals-decided', 'Old /proposals?status=accepted → the proposals by status (W7’s list; with a status All activity keeps it, W9).');
    await visit('/search?q=payout', 'search', 'Search “payout” across spaces.');
    // W10: the ⌘K palette (query and empty), the Search tab, Manage (task list, Connect step 2, Audit with a picker open).
    await step('palette', 'The ⌘K palette with a query (W10): Documents (title · place · age · snippet), Conversations, People agents and spaces, Actions.', async () => {
      await page.keyboard.press('ControlOrMeta+k');
      const pal = page.getByRole('dialog', { name: 'Search or jump to' });
      await pal.getByRole('combobox', { name: 'Search or jump to' }).fill('onb');
      await expect(pal.getByRole('group', { name: 'Documents' })).toBeVisible();
    }, doc('proj-atlas', 'round-2/retro-2026-11-28.md'));
    await step('palette-empty', 'The ⌘K palette with an empty query (W10): recent documents and conversations, actions.', async () => {
      await page.keyboard.press('ControlOrMeta+k');
      await expect(page.getByRole('dialog', { name: 'Search or jump to' }).getByRole('listbox', { name: 'Results' })).toBeVisible();
    }, '/');
    await step('search-tab', 'The Search tab (W10): names and titles as you type (jump), then the document text (search).', async () => {
      await page.getByRole('searchbox', { name: 'Query' }).fill('payout');
      await expect(page.getByRole('main').getByRole('group', { name: 'Documents' })).toBeVisible();
    }, '/search?q=payout');
    await visit('/manage', 'manage', 'Manage (W10): the task list; on desktop the first task (Connect an agent) beside it.');
    await step('connect-step2', 'Connect an agent, step 2 (W10): spaces and roles with the form-only summary “You are granting”.', async () => {
      await page.getByLabel('Display name').fill('Designer B');
      await page.getByRole('button', { name: 'Continue' }).click();
      const spaces = page.getByRole('list', { name: '2. Spaces and roles' });
      await spaces.getByRole('checkbox').nth(0).check();
      await spaces.getByRole('checkbox').nth(1).check();
      await expect(page.getByLabel('You are granting')).toBeVisible();
    }, '/manage/connect');
    await step('audit-picker', 'What did Coder do? (W10): the question with the Operation picker open, groups below, polling hidden.', async () => {
      await expect(page.getByRole('region', { name: 'Audit groups' })).toBeVisible();
      await page.getByRole('combobox', { name: 'Operation' }).fill('han');
      await expect(page.getByRole('listbox', { name: 'Operation' })).toBeVisible();
    }, '/manage/audit?principal=coder');
    await visit('/manage/agents', 'agents', 'Manage → Agents and people (W10): the administrators’ list (was /admin/agents).');
    await visit('/manage/agents/coder', 'agent-page', 'Manage → an agent (coder): overview and edit.');
    await visit('/manage/agents/coder/access', 'agent-access', 'Manage → an agent → Access.');
    await visit('/manage/agents/ext-oskar-agent', 'agent-external', 'Manage → the external agent.');
    await visit('/manage/agents/old-indexer', 'agent-disabled', 'Manage → the disabled agent.');
    // W9 (for W11): People & agents, the agent / person page (both blocks; tabs below 1100 px), the thread.
    await visit('/people', 'people', 'People & agents (W9): Agents · Outside agents · People · Disabled; filter and pills.');
    await visit('/people/coder', 'person', 'Agent page (W9): hero, three facts, Conversations | Recent work (tabs on a phone).');
    await visit('/people/coder?tab=work', 'person-work', 'Agent page with ?tab=work (W9): Recent work selected (the phone and medium tab).');
    if (!phone) {
      await step('person-medium', 'Agent page at 1000 px (W9): the two blocks become tabs (Segmented).', async () => {
        await page.setViewportSize({ width: 1000, height: 900 });
        await page.waitForTimeout(200);
      }, '/people/coder');
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await visit('/people/ext-oskar-agent', 'person-outside', 'The outside agent’s page (W9): messages only, no Writes-in fact.');
    await visit('/people/old-indexer', 'person-disabled', 'The disabled agent’s page (W9): “Disabled on …”, no Message.');
    await visit('/people/coder/conversations', 'person-conversations', 'All conversations of coder (W9), state filter.');
    await step('thread', 'Thread (W9): coder ↔ atlas-lead, 7 messages, the owner is an observer (observer note).', async () => {
      await page.locator('main a[href^="/c/"]').filter({ hasText: /How did you run design round 2/ }).first().click();
      await expect(page.getByRole('heading', { level: 1, name: /How did you run design round 2/ })).toBeVisible();
    }, '/people/coder/conversations');
    await step('thread-reply', 'Thread (W9) where the owner is a party: Reply open (Composer).', async () => {
      await page.locator('main a[href^="/c/"]').filter({ hasText: /Fix the screenshot tour/ }).first().click();
      await page.getByRole('button', { name: 'Reply' }).click();
      await page.getByRole('textbox', { name: /^Reply to / }).fill('Thanks — it is green again on main.');
    }, '/people/coder/conversations');
    await visit('/manage/groups', 'groups', 'Manage → Groups.');
    await visit('/manage/audit', 'audit', 'What did … do? (W10): everyone, the last 7 days, grouped, polling hidden.');
    await visit('/manage/audit?principal=coder&view=calls', 'audit-by-agent', 'What did Coder do? → Show every call (the 1.20 table).');
    await visit('/manage/access?principal=coder', 'access', 'Manage → Who can see… (W10): what Coder can see and why.');
    await visit('/account', 'account', 'Account (W10, restyled).');
    await visit('/s/proj-hive/members', 'space-members', 'Space → Members.');
    await visit('/s/proj-hive/settings', 'space-settings', 'Space → Settings.');
    await visit('/manage/settings', 'admin-settings', 'Manage → Settings (archived spaces).');

  }

  const nBad = entries.reduce((n, e) => n + e.probe.reduce((k, r) => k + r.bad.length, 0), 0);
  const nInfo = entries.reduce((n, e) => n + e.probe.reduce((k, r) => k + r.info.length, 0), 0);
  const probeFails = entries.flatMap((e) => e.probe.flatMap((r) => tally(r.bad).map((b) => `${e.file} @ ${r.width}: ${b}`)));
  const probeCell = (e: Entry): string =>
    e.probe.length ? e.probe.map((r) => `${r.width}: ${r.bad.length ? `**${r.bad.length} ✗**` : '0'} / ${r.info.length} E/C`).join(' · ') : '—';
  const probeSection = (): string[] => {
    if (PROBE_MODE === 'off') return ['## Overflow probe', '', 'Not run (SHOTS_PROBE=off).', ''];
    const widths = [...new Set(entries.flatMap((e) => e.probe.map((r) => r.width)))].join(', ');
    const out = [
      '## Overflow probe',
      '',
      `Rules: spec §5.2 (\`overflow-probe.js\`). Widths: ${widths}. Mode: \`SHOTS_PROBE=${PROBE_MODE}\`${PROBE_MODE === 'fail' ? ' (any failure fails the run)' : ' (failures listed, the run does not fail on them)'}.`,
      `Overflow failures (P/X/B/W/T/O/V): **${nBad}** · policy truncations (E/C, for review): ${nInfo}. Full list: [probe-report.txt](probe-report.txt).`,
      '',
    ];
    for (const e of entries) {
      for (const r of e.probe) {
        if (!r.bad.length && !r.info.length) continue;
        out.push(`### ${e.file} @ ${r.width}`, '');
        out.push(...tally(r.bad).map((b) => `- ✗ \`${mdCell(b)}\``));
        if (r.info.length) out.push('', `<details><summary>${r.info.length} policy truncations (E/C)</summary>`, '', ...tally(r.info).map((i) => `- \`${mdCell(i)}\``), '', '</details>');
        out.push('');
      }
    }
    return out;
  };
  const report = [
    `Overflow probe — ${folder(info)} — ${entries.length} screens — rules in web/screenshots/overflow-probe.js (spec §5.2)`,
    `TOTAL overflow findings (P/X/B/W/T/O/V): ${nBad}`,
    `Policy truncations listed for review (E ellipsis, C clamp): ${nInfo}`,
    '',
    ...entries.flatMap((e) =>
      e.probe.flatMap((r) => [
        `${e.file} (${e.route}) @ ${r.width}: ${r.bad.length} overflow, ${r.info.length} policy truncations (E/C)`,
        ...tally(r.bad).map((b) => `   ✗ ${b}`),
        ...tally(r.info).map((i) => `      · ${i}`),
      ]),
    ),
    '',
  ];
  if (PROBE_MODE !== 'off') fs.writeFileSync(path.join(dir, 'probe-report.txt'), report.join('\n'));

  const lines = [
    `# Fleet tour — ${folder(info)}`,
    '',
    'Generated by `npm run screenshots:fleet` (scripts/fleet-server.ts + web/screenshots/fleet.spec.ts). Signed in as alex',
    `(superadmin), clock 2026-12-03 10:00 UTC, Europe/Madrid. Full page up to ${MAX_SCREENS} screens high, @2x.${QUIET ? ' Seed: quiet state (SHOTS_STATE=quiet).' : ''}`,
    '',
    '| # | File | Route | What it shows | Probe (width: failures / E·C) |',
    '| --- | --- | --- | --- | --- |',
    ...entries.map((e, i) => `| ${i + 1} | [${e.file}](${e.file}) | \`${e.route}\` | ${e.description} | ${probeCell(e)} |`),
    '',
    ...(failures.length ? ['## Steps that failed', '', ...failures.map((f) => `- ${f}`), ''] : []),
    ...probeSection(),
  ];
  fs.writeFileSync(path.join(dir, 'INDEX.md'), lines.join('\n'));
  if (PROBE_MODE === 'fail') {
    const head = probeFails.slice(0, 20).join('\n');
    expect.soft(nBad, `overflow probe failures (P/X/B/W/T/O/V), all in INDEX.md; SHOTS_PROBE=report lists them without failing:\n${head}`).toBe(0);
  }
  expect(failures, 'tour steps that failed').toEqual([]);
});
