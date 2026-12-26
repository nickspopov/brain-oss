// Playwright smoke on desktop and phone (390): login, tree, reading,
// search, editing with a conflict, history and revert, issuing a token, the "needs attention" feed,
// a proposal with a decision, export with download; an axe-core accessibility check (the
// Lighthouse rules) with no critical findings.
import fs from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

const ALICE_PASSWORD = 'correct-horse-battery-staple';

function state(): { origin: string; tokens: Record<string, string>; passwords: Record<string, string> } {
  const p = process.env.SMOKE_STATE;
  if (!p) throw new Error('SMOKE_STATE is not set');
  return JSON.parse(fs.readFileSync(p, 'utf8')) as { origin: string; tokens: Record<string, string>; passwords: Record<string, string> };
}

const isPhone = (info: TestInfo) => info.project.name === 'phone';

// CSP without 'unsafe-inline': no screen may violate it in any way (e.g. the editor's <style>).
// Violations are only visible in the browser console, so they are collected on every test.
const cspViolations = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const seen: string[] = [];
  cspViolations.set(page, seen);
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) seen.push(`${page.url()}: ${m.text()}`);
  });
});
test.afterEach(({ page }) => {
  expect(cspViolations.get(page) ?? [], 'CSP violations').toEqual([]);
});

async function login(page: Page, next = '/'): Promise<void> {
  await page.goto(next);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('Name').fill('alice');
  await page.getByLabel('Password').fill(ALICE_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: /^Account menu/ })).toBeVisible();
}

/** No critical accessibility findings (axe-core is the accessibility engine behind Lighthouse). */
async function a11y(page: Page, where: string): Promise<void> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
  const critical = r.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  const text = critical.map((v) => `${v.impact} ${v.id}: ${v.help} — ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`).join('\n');
  const minor = r.violations.filter((v) => v.impact !== 'critical' && v.impact !== 'serious').map((v) => `${v.impact} ${v.id}`);
  console.log(`a11y ${test.info().project.name} ${where}: ${r.passes.length} rules pass, critical/serious ${critical.length}${minor.length ? `, other: ${minor.join(', ')}` : ''}`);
  expect(text, `a11y at ${where}`).toBe('');
  // Phone (390): the page is no wider than the screen; wide tables and diffs scroll within themselves.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `horizontal overflow at ${where}`).toBeLessThanOrEqual(0);
}

/** Writes "as the agent" via REST with a token (the conflict and seeding don't depend on the UI). */
async function agentWrite(page: Page, path: string, content: string): Promise<number> {
  const s = state();
  const auth = { Authorization: `Bearer ${s.tokens['alice-assistant']}` };
  const meta = await page.request.post(`${s.origin}/api/v1/ops/read`, { headers: auth, data: { space: 'shared', path, format: 'meta' } });
  const rev = ((await meta.json()) as { result: { doc: { rev: number } } }).result.doc.rev;
  const res = await page.request.post(`${s.origin}/api/v1/ops/write`, { headers: auth, data: { space: 'shared', path, content, expected_rev: rev, message: 'concurrent agent edit' } });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { result: { doc: { rev: number } } }).result.doc.rev;
}

// The UI is always English. The built bundle carries no Cyrillic except third-party data that is
// not UI text (linkify-it's list of top-level domains has the Russian TLD `\u0440\u0444`); a page without user data shows none.
const BUNDLE_ALLOWED = new Set(['\u0440\u0444']);
test('the built bundle and a page without user data have no Cyrillic', async ({ page }, info) => {
  test.skip(isPhone(info), 'one check of the bundle is enough');
  const dist = path.resolve(import.meta.dirname, '../dist');
  const files = [path.join(dist, 'index.html'), ...fs.readdirSync(path.join(dist, 'assets')).map((f) => path.join(dist, 'assets', f))];
  expect(files.some((f) => f.endsWith('.js'))).toBe(true);
  const found: string[] = [];
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/[\u0400-\u04FF]+/g)) if (!BUNDLE_ALLOWED.has(m[0])) found.push(`${path.basename(f)}: ${m[0]}`);
  }
  expect(found).toEqual([]);
  expect(fs.readFileSync(path.join(dist, 'index.html'), 'utf8')).toContain('<html lang="en">');
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toMatch(/[\u0400-\u04FF]/);
});

test('login, spaces, tree, read, search', async ({ page }, info) => {
  await login(page);
  // UI v2: `/` is Today (W7: the greeting and the waiting list); the spaces list moved to Library (`/library`).
  await expect(page.getByRole('heading', { name: /^Good (morning|afternoon|evening), /, level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Waiting for you', level: 2 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Spaces', level: 1 })).toHaveCount(0);
  await a11y(page, 'today');

  const sidebar = page.getByRole('complementary', { name: 'Navigation' });
  const tabs = page.getByRole('navigation', { name: 'Sections', exact: true });
  if (isPhone(info)) {
    // On the phone the bottom tab bar replaces the slide-out panel: Today · Library · People & agents · Search.
    await expect(tabs).toBeInViewport();
    await expect(tabs.getByRole('link')).toHaveText([/^Today/, 'Library', 'People & agents', 'Search']);
    await expect(sidebar).toHaveCount(0);
    await tabs.getByRole('link', { name: 'Library' }).click();
  } else {
    await expect(tabs).toHaveCount(0);
    await sidebar.getByRole('link', { name: 'Library', exact: true }).click();
  }
  if (isPhone(info)) await expect(page.getByRole('heading', { name: 'Spaces', level: 1 })).toBeVisible();
  else {
    // A wide screen goes on to a space, beside the list.
    await expect(page).toHaveURL(/\/s\/[a-z0-9-]+$/);
    await expect(page.getByRole('main').getByRole('heading', { name: 'Spaces', level: 2 })).toBeVisible();
  }
  await a11y(page, 'spaces');

  if (isPhone(info)) {
    await page.getByRole('main').getByRole('link', { name: /^Shared/ }).first().click();
    // The tab bar stays on screen, with Library selected.
    await expect(tabs.getByRole('link', { name: 'Library' })).toHaveAttribute('aria-current', 'page');
    await expect(tabs).toBeInViewport();
  } else {
    // Until pins exist the sidebar lists the spaces.
    await sidebar.getByRole('link', { name: 'Shared' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Shared', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'New document' })).toBeVisible();
  const tree = page.getByRole('main').getByRole('tree');
  await tree.getByRole('link', { name: /welcome/ }).click();
  await expect(page.getByRole('heading', { name: 'Welcome' }).first()).toBeVisible();
  await expect(page.getByText('alice-helper').first()).toBeVisible();
  await a11y(page, 'document');

  // Search is reached from the shell: the sidebar's Find (⌘K) on desktop, the Search tab on the phone.
  if (isPhone(info)) await tabs.getByRole('link', { name: 'Search' }).click();
  else {
    // Desktop (W10): Find opens the ⌘K palette; its footer leads to the document text search.
    await sidebar.getByRole('button', { name: /^Search or jump to/ }).click();
    const palette = page.getByRole('dialog', { name: 'Search or jump to' });
    await expect(palette).toBeVisible();
    await a11y(page, 'palette');
    await palette.getByRole('combobox', { name: 'Search or jump to' }).fill('welcome');
    await expect(palette.getByRole('option', { name: /Welcome|welcome/ }).first()).toBeVisible();
    await palette.getByRole('combobox', { name: 'Search or jump to' }).press('Escape');
    await expect(palette).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+k');
    await expect(palette).toBeVisible();
    await palette.getByRole('link', { name: /^Search document text/ }).click();
  }
  await expect(page).toHaveURL(/\/search/);
  await page.getByRole('main').getByRole('searchbox', { name: 'Query' }).fill('knowledge');
  await page.getByRole('main').getByRole('searchbox', { name: 'Query' }).press('Enter');
  await expect(page.getByRole('main').getByRole('link', { name: /Welcome|welcome/ }).first()).toBeVisible();
});

test('edit with a conflict, then history and one-click revert', async ({ page }, info) => {
  const path = `smoke-${info.project.name}.md`;
  await login(page, `/s/shared/edit/${path}`);
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();
  // CodeMirror's base theme was applied (under CSP: via adoptedStyleSheets in the shadow root).

  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\nMy line from the browser.\n');
  // While the human edits, the agent writes its own version.
  const theirs = await agentWrite(page, path, `# Document ${info.project.name}\n\nAgent version.\n`);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'Conflict: nothing was saved' })).toBeVisible();
  await expect(page.getByLabel('Difference between the current version and mine')).toContainText('My line from the browser.');
  await a11y(page, 'conflict');
  await page.getByRole('button', { name: `Keep editing on top of revision ${theirs}` }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(new RegExp(`/s/shared/d/${path.replace('.', '\\.')}`));
  await expect(page.getByText('My line from the browser.')).toBeVisible();

  await page.goto(`/s/shared/history/${path}`);
  await expect(page.getByRole('heading', { name: /History/ })).toBeVisible();
  // UI v2 History panel (W8): select revision 1, then Restore it… asks before Revert to rev 1.
  await page.getByRole('button', { name: /Revision 2\b/ }).click();
  const changes = page.getByRole('region', { name: 'Compare revisions' });
  await expect(changes.getByRole('group', { name: 'Difference between revisions 1 and 2' })).toBeInViewport();
  await expect(changes.getByText(/@@|\+\+\+/)).toHaveCount(0);
  if (isPhone(info)) {
    // The difference is under the list: the page went there, and back.
    await expect(changes).toBeFocused();
    await changes.getByRole('button', { name: 'Back to the list' }).click();
    await expect(page.getByRole('button', { name: /Revision 2\b/ })).toBeFocused();
    await expect(page.getByRole('button', { name: /Revision 2\b/ })).toBeInViewport();
  }
  await page.getByRole('button', { name: /Revision 1\b/ }).click();
  await page.getByRole('button', { name: 'Restore it…' }).click();
  await page.getByRole('button', { name: 'Revert to rev 1' }).click();
  await expect(page.getByText(/Reverted: revision \d+\./)).toBeVisible();
  await page.goto(`/s/shared/d/${path}`);
  await expect(page.getByText('First version.')).toBeVisible();
  await expect(page.getByText('My line from the browser.')).toHaveCount(0);
});

test('the editor: Save stays in sight in a long text, leaving asks, the text survives a reload', async ({ page }, info) => {
  const path = `long-${info.project.name}.md`;
  const s = state();
  const content = '# Long\n' + Array.from({ length: 300 }, (_, i) => `\nParagraph ${i + 1}.\n`).join('');
  const created = await page.request.post(`${s.origin}/api/v1/ops/write`, { headers: { Authorization: `Bearer ${s.tokens['alice-assistant']}` }, data: { space: 'shared', path, content, message: 'seed' } });
  expect(created.status()).toBe(200);
  await login(page, `/s/shared/edit/${path}`);
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('My unsaved line.');
  await expect(page.getByText('My unsaved line.').first()).toBeInViewport();
  await expect(page.getByText('Unsaved changes')).toBeInViewport({ ratio: 1 });
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click({ trial: true }); // nothing covers it

  await page.getByRole('link', { name: 'Library' }).first().click();
  const ask = page.getByRole('dialog', { name: 'Leave without saving?' });
  await expect(ask).toBeVisible();
  await expect(ask.getByRole('button', { name: 'Stay' })).toBeFocused();
  await a11y(page, 'leave question');
  await page.keyboard.press('Escape');
  await expect(ask).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/s/shared/edit/${path}`));

  page.once('dialog', (d) => void d.accept()); // the browser's own question
  await page.reload();
  await expect(page.getByText(/^Restore your unsaved text from \d\d:\d\d\?$/)).toBeVisible();
  await a11y(page, 'draft offer');
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page).toHaveURL(new RegExp(`/s/shared/d/${path}`));
  await expect(page.getByText('My unsaved line.')).toBeVisible();
});

test('task-list checkboxes: click and Space flip that item in the source, a stale page reloads, old revisions are read-only', async ({ page }, info) => {
  const path = `tasks-${info.project.name}.md`;
  const s = state();
  const auth = { Authorization: `Bearer ${s.tokens['alice-assistant']}` };
  const first = '# Tasks\n\n- [ ] same\n- [ ] same\n- [x] done\n\n```\n- [ ] in code\n```\n';
  const created = await page.request.post(`${s.origin}/api/v1/ops/write`, { headers: auth, data: { space: 'shared', path, content: first, message: 'seed tasks' } });
  expect(created.status()).toBe(200);
  const content = async () => {
    const r = await page.request.post(`${s.origin}/api/v1/ops/read`, { headers: auth, data: { space: 'shared', path } });
    return ((await r.json()) as { result: { content: string } }).result.content;
  };

  await login(page, `/s/shared/d/${path}`);
  const boxes = page.getByRole('checkbox');
  await expect(boxes).toHaveCount(3);
  await expect(boxes.nth(2)).toBeChecked();
  // The second of two identical items, by pointer.
  await boxes.nth(1).click();
  await expect.poll(content).toBe(first.replace('- [ ] same\n- [ ] same', '- [ ] same\n- [x] same'));
  await expect(boxes.nth(1)).toBeChecked();
  // The first one by keyboard: Space toggles, the focus stays on the box after the reload.
  await boxes.nth(0).focus();
  await page.keyboard.press('Space');
  await expect.poll(content).toBe(first.replace('- [ ] same\n- [ ] same', '- [x] same\n- [x] same'));
  await expect(boxes.nth(0)).toBeChecked();
  await expect(boxes.nth(0)).toBeFocused();
  await a11y(page, 'task list');

  // An agent writes meanwhile: the toggle is refused, the box goes back, the page reloads and says so.
  await agentWrite(page, path, '# Tasks\n\n- [x] same\n- [x] same\n- [x] done\n- [ ] from the agent\n');
  await boxes.nth(2).click();
  await expect(page.locator('.toast')).toHaveText('The document changed in the meantime. It is reloaded; try again.');
  await expect(boxes).toHaveCount(4);
  await expect(boxes.nth(2)).toBeChecked();
  expect(await content()).toBe('# Tasks\n\n- [x] same\n- [x] same\n- [x] done\n- [ ] from the agent\n');

  // An old revision shows its boxes, disabled.
  await page.goto(`/s/shared/d/${path}?rev=1`);
  await expect(boxes).toHaveCount(3);
  for (let i = 0; i < 3; i++) await expect(boxes.nth(i)).toBeDisabled();
});

test('rules that wait: the whole text is in sight above Approve, long lines included, and Approve puts it in force', async ({ page }, info) => {
  const s = state();
  const call = async (op: string, data: Record<string, unknown>) => page.request.post(`${s.origin}/api/v1/ops/${op}`, { headers: { Authorization: `Bearer ${s.tokens.alphabot}` }, data });
  const at = { space: 'proj-alpha', path: 'AGENTS.md' };
  const before = await call('read', { ...at, format: 'meta' });
  const rev = before.ok() ? ((await before.json()) as { result: { doc: { rev: number } } }).result.doc.rev : 0;
  const content = `---\nnote: folded in the page below\n---\n# Rules ${info.project.name}\n\n${'a rule that goes on and on '.repeat(20)}THE END\n`;
  expect((await call('write', { ...at, content, expected_rev: rev, message: 'rules' })).status()).toBe(200);
  await login(page, '/s/proj-alpha/d/AGENTS.md');
  const source = page.getByRole('region', { name: 'The whole text, as agents will get it when you approve it' });
  await expect(source.locator('pre')).toContainText('note: folded in the page below');
  const cut = await source.locator('pre').evaluate((el) => [el, el.parentElement!].map((e) => e.scrollWidth - e.clientWidth));
  expect(cut).toEqual([0, 0]);
  await a11y(page, 'rules to approve');
  await source.getByRole('button', { name: 'Approve this text' }).click();
  await expect(source).toHaveCount(0);
  const read = ((await (await call('read', at)).json()) as { result: { space_rules?: boolean; rules_pending?: unknown } }).result;
  expect([read.space_rules, read.rules_pending]).toEqual([true, undefined]);
});

test('markdown extras: alignment, h4, strike and callouts look the same in the reader and in the editor preview', async ({ page }, info) => {
  const path = `extras-${info.project.name}.md`;
  const s = state();
  const content = '# Extras\n\n### Third\n\n#### Fourth\n\nBody ~old~ text.\n\n| Name | Mid | Count |\n| --- | :-: | --: |\n| ferry | a | 12 |\n\n> [!WARNING]\n> Mind the [gap](gap.md).\n\n> [!NOTE]\n> Noted.\n\n> plain quote\n';
  const created = await page.request.post(`${s.origin}/api/v1/ops/write`, { headers: { Authorization: `Bearer ${s.tokens['alice-assistant']}` }, data: { space: 'shared', path, content, message: 'seed' } });
  expect(created.status()).toBe(200);
  const check = async (root: string) => {
    const at = page.locator(root);
    await expect(at.locator('td').nth(0)).toHaveCSS('text-align', /^(left|start)$/);
    for (const cell of ['th', 'td']) {
      await expect(at.locator(cell).nth(1)).toHaveCSS('text-align', 'center');
      await expect(at.locator(cell).nth(2)).toHaveCSS('text-align', 'right');
    }
    await expect(at.locator('s')).toHaveCSS('text-decoration-line', 'line-through');
    const callouts = at.getByRole('note');
    await expect(callouts.locator('.callout-title')).toHaveText(['Warning', 'Note']);
    const looks = await at.evaluate((el) => {
      const head = (sel: string) => {
        const { fontSize, fontWeight, color } = getComputedStyle(el.querySelector(sel)!);
        return { size: parseFloat(fontSize), fontWeight, color };
      };
      const [h3, h4, p] = [head('h3'), head('h4'), head('p')];
      return {
        heads: h3.size > h4.size && h3.color !== h4.color && h4.fontWeight === '600' && p.fontWeight === '400',
        edges: Array.from(el.querySelectorAll('blockquote'), (q) => getComputedStyle(q).borderLeftColor),
        icons: Array.from(el.querySelectorAll('.callout-title'), (t) => getComputedStyle(t, '::before').maskImage.startsWith('url("data:image/svg+xml,')),
      };
    });
    expect(looks.heads).toBe(true);
    expect(new Set(looks.edges).size).toBe(3);
    expect(looks.icons).toEqual([true, true]);
  };
  await login(page, `/s/shared/d/${path}`);
  await check('.prose');
  await a11y(page, 'markdown extras');
  await page.goto(`/s/shared/edit/${path}`);
  if (info.project.name === 'phone') await page.getByRole('tab', { name: 'Preview' }).click();
  await check('.pane.pv .md');
});

test('after a delete, a log out and a login as someone else in the same tab, Back does not name the document', async ({ page }, info) => {
  const p = info.project.name;
  const s = state();
  const post = async (url: string, data: object) => {
    const res = await page.request.post(`${s.origin}/api/v1/${url}`, { headers: { 'X-Brain-Client': 'brain-web', Origin: s.origin }, data });
    expect(res.status(), url).toBe(200);
  };
  const bob = { space: 'shared', subject: { type: 'principal', name: 'bob' } };
  const folder = { ...bob, scope: 'path', path_prefix: `private-${p}/` };
  await login(page);
  await post('ops/write', { space: 'shared', path: `private-${p}/offer.md`, content: `# Zebra offer ${p}\n`, message: 'smoke' });
  await post('ops/admin_grant_set', { ...bob, scope: 'space', role: 'read' });
  await post('ops/admin_grant_set', { ...folder, role: 'none' });

  await page.goto(`/s/shared/d/private-${p}/offer.md`);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Move to trash' }).click();
  const line = page.getByText('The document is in the trash.');
  await expect(line).toBeVisible();
  const entry = await page.evaluate(() => JSON.stringify(history.state));
  expect(entry).toContain('deleted');
  expect(entry).not.toMatch(/zebra|offer/i);

  // On to another page first, so that logging out leaves the entry of the delete as it is.
  await page.getByRole('main').locator('a[href="/s/shared/d/welcome.md"]').first().click();
  await expect(page.getByText('Shared team knowledge.')).toBeVisible();
  await page.getByRole('button', { name: /^Account menu/ }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.getByLabel('Name').fill('bob');
  await page.getByLabel('Password').fill(s.passwords.bob!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: /^Account menu.*bob/ })).toBeVisible();

  for (let i = 0; i < 4 && !/\/s\/shared$/.test(page.url()); i++) await page.goBack();
  await expect(page).toHaveURL(/\/s\/shared$/);
  await expect(line).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(history.state))).toBe(entry);
  // Of this run's document only: the folder of the run before is open to bob again.
  expect(await page.locator('body').innerText()).not.toMatch(new RegExp(`offer ${p}|private-${p}`, 'i'));

  await post('auth/login', { name: 'alice', password: ALICE_PASSWORD });
  await post('ops/admin_grant_remove', { ...bob, scope: 'space' });
  await post('ops/admin_grant_remove', folder);
});

test('issue a token shown once', async ({ page }, info) => {
  await login(page, '/admin/agents/alice-helper/connection');
  await page.getByLabel('Label').fill(`smoke ${info.project.name}`);
  await page.getByRole('button', { name: 'Issue token' }).click();
  const token = page.getByLabel('New token');
  await expect(token).toContainText('brn_');
  await a11y(page, 'token');
  await page.getByRole('button', { name: 'I saved the token, hide it' }).click();
  await expect(page.getByLabel('New token')).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Tokens' })).toContainText(`smoke ${info.project.name}`);
});

test('connect agent: bundle once, Connected only after the agent calls, negative probe', async ({ page }, info) => {
  const s = state();
  await login(page, '/manage/agents');
  await page.getByRole('link', { name: 'Connect agent' }).click();
  await page.getByLabel('Display name').fill(`Smoke ${info.project.name}`);
  await page.getByLabel('Handle').fill(`smoke-connect-${info.project.name}`);
  // Three steps (W10): Who is it → What may it see (with the form-only summary) → Hand it over.
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('checkbox', { name: /^Shared/ }).check();
  await expect(page.getByLabel('You are granting')).toContainText('Shared as Viewer');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create and show the config' }).click();
  const token = (await page.getByLabel('Brain token').textContent()) ?? '';
  expect(token).toMatch(/^brn_/);
  await expect(page.getByLabel('Config for claude-code')).toContainText(`claude mcp add --transport http brain ${s.origin}/mcp/v1 --header "Authorization: Bearer ${token}"`);
  await expect(page.getByText(/Waiting for Smoke/)).toBeVisible();
  await a11y(page, 'connect once');
  // The agent's first authenticated call flips it.
  const r = await page.request.post(`${s.origin}/api/v1/ops/whoami`, { headers: { Authorization: `Bearer ${token}` }, data: {} });
  expect(r.status()).toBe(200);
  await expect(page.getByText(/Connected: Smoke .* called Brain/)).toBeVisible();
  await expect(page.getByRole('list', { name: 'Sees' })).toContainText('Viewer');
  await expect(page.getByText('Isolation checked.')).toBeVisible();
});

test('feed with the attention filter', async ({ page }) => {
  // UI v2 (W9): /feed is All activity (/activity); "Needs attention" is the Flagged filter (kind=flagged); events are
  // rows (li.ev) of days; a flagged edit says "Flagged for review".
  await login(page, '/feed');
  await expect(page).toHaveURL(/\/activity/);
  await expect(page.locator('main li.ev').first()).toBeVisible();
  await page.getByRole('group', { name: 'Activity filters' }).getByRole('button', { name: 'Flagged' }).click();
  await expect(page).toHaveURL(/kind=flagged/);
  const item = page.locator('main li.ev').filter({ hasText: 'Soup' });
  await expect(item).toBeVisible();
  await expect(item.getByText(/Flagged for review/)).toBeVisible();
  await expect(page.locator('main li.ev').filter({ hasText: 'Welcome' })).toHaveCount(0);
  await a11y(page, 'feed');
  // Dark theme (the default theme follows the system): contrast without serious findings too.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.locator('main li.ev').filter({ hasText: 'Soup' })).toBeVisible();
  await a11y(page, 'feed (dark)');
});

test('proposal queue: diff and accept', async ({ page }, info) => {
  await login(page, '/proposals');
  // W7: /proposals is Today's proposals (`/?only=proposals`); the proposal opens from its row's “Open document”.
  await expect(page).toHaveURL(/\/\?only=proposals$/);
  const card = page.locator('main li.w').filter({ hasText: `Plan ${info.project.name}` }).getByRole('link', { name: 'Open document' });
  await card.click();
  await expect(page).toHaveURL(/\/proposals\/[^/?]+$/);
  await expect(page.getByLabel('Difference between the current and the proposed version')).toContainText('+step 2');
  await a11y(page, 'proposal');
  const accept = page.getByRole('region', { name: 'Decision' }).getByRole('button', { name: 'Accept' });
  await expect(accept).toBeInViewport();
  await accept.click();
  await expect(page.getByText(/Accepted: revision \d+\./)).toBeVisible();
  await page.goto(`/s/shared/d/plan-${info.project.name}.md`);
  await expect(page.getByText('step 2')).toBeVisible();
});

test('export a space and download the archive', async ({ page }) => {
  await login(page, '/export?space=shared');
  await page.getByRole('button', { name: 'Build archive' }).click();
  const link = page.getByRole('link', { name: 'Download archive' });
  await expect(link).toBeVisible();
  await a11y(page, 'export');
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  const file = await download.path();
  const bytes = fs.readFileSync(file);
  expect(bytes.length).toBeGreaterThan(100);
  expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]); // gzip
});

test('audit under Advanced', async ({ page }) => {
  // W10: /admin/audit is Manage → What did … do?, grouped; "Show every call" is the entries table.
  await login(page, '/admin/audit');
  await expect(page.getByRole('region', { name: 'Audit groups' })).toBeVisible();
  await a11y(page, 'audit grouped');
  await page.getByRole('button', { name: /Show every call/ }).click();
  await expect(page.getByTestId('audit-entry').first()).toBeVisible();
  await page.getByRole('combobox', { name: 'Operation' }).fill('write');
  await page.getByRole('option', { name: /^write/ }).first().click();
  await expect(page).toHaveURL(/op=write/);
  await expect(page.getByTestId('audit-entry').first()).toContainText('write');
  await a11y(page, 'audit');
});
