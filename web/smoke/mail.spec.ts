// Mail in a real browser: on a phone the list and a message are one pane at a time, with the list's scroll position kept;
// on desktop the newest message opens by itself without a receipt. Layout and scrolling, which jsdom cannot show.
import fs from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const s = () => JSON.parse(fs.readFileSync(process.env.SMOKE_STATE!, 'utf8')) as { origin: string; tokens: Record<string, string> };

async function agent<T>(page: Page, op: string, data: unknown): Promise<T> {
  const { origin, tokens } = s();
  const res = await page.request.post(`${origin}/api/v1/ops/${op}`, { headers: { Authorization: `Bearer ${tokens['alice-assistant']}` }, data });
  expect(res.status(), `${op}: ${await res.text()}`).toBe(200);
  return ((await res.json()) as { result: T }).result;
}

test('Inbox: the newest opens unread on desktop; on a phone a message is the only pane and Back restores the list', async ({ page }, info) => {
  const phone = info.project.name === 'phone';
  const N = 16;
  const ids: string[] = [];
  for (let i = 1; i <= N; i++) {
    const r = await agent<{ message: { id: string } }>(page, 'handoff_send', { to: 'alice', title: `${info.project.name} note ${i}`, body: `Text of note ${i}.\n\n${'A line of the message.\n\n'.repeat(12)}` });
    ids.push(r.message.id);
  }
  const outbox = async () => (await agent<{ messages: { id: string; status: string }[] }>(page, 'handoff_inbox', { box: 'out', include_done: true })).messages;
  const status = async (id: string) => (await outbox()).find((m) => m.id === id)?.status;

  await page.goto('/inbox');
  await page.getByLabel('Name').fill('alice');
  await page.getByLabel('Password').fill('correct-horse-battery-staple');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId(`thread-${ids[0]}`)).toBeVisible();
  const heading = (i: number) => page.getByRole('heading', { level: 2, name: `${info.project.name} note ${i}`, exact: true });
  const main = page.locator('#main');

  if (phone) {
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole('article')).toHaveCount(0);
    await page.getByTestId(`thread-${ids[0]}`).scrollIntoViewIfNeeded();
    const top = await main.evaluate((e) => e.scrollTop);
    expect(top).toBeGreaterThan(100);
    await page.getByTestId(`thread-${ids[0]}`).tap();
    await expect(heading(1)).toBeInViewport();
    await expect(heading(1)).toBeFocused();
    await expect(page.getByRole('tablist')).toHaveCount(0);
    await expect(page.getByText('Text of note 1.')).toBeInViewport();
    // The text keeps a gap from the avatar.
    const gap = await page.getByTestId(`msg-${ids[0]}`).evaluate((li) => li.querySelector('.hd')!.getBoundingClientRect().left - li.querySelector('.av')!.getBoundingClientRect().right);
    expect(gap).toBeGreaterThanOrEqual(8);
    await page.reload();
    await expect(heading(1)).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).tap();
    await expect(page.getByRole('tablist')).toBeVisible();
    // Opened from the list: both Back controls return to the same place.
    for (const back of [() => page.getByRole('button', { name: 'Back' }).tap(), () => page.goBack()]) {
      const before = await main.evaluate((e) => (e.scrollTop = 260));
      await page.getByTestId(`thread-${ids[N - 8]}`).tap();
      await expect(heading(N - 7)).toBeFocused();
      await back();
      await expect(page.getByRole('tablist')).toBeVisible();
      expect(Math.abs((await main.evaluate((e) => e.scrollTop)) - before)).toBeLessThanOrEqual(1);
    }
  } else {
    await expect(heading(N)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/inbox/${ids[N - 1]}$`));
    await expect(page.getByText(`Text of note ${N}.`, { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText(`Text of note ${N}.`, { exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(await status(ids[N - 1]!)).toBe('new');
    await page.getByTestId(`thread-${ids[N - 1]}`).click();
    await expect.poll(() => status(ids[N - 1]!)).toBe('received');
  }
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
  expect(r.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious').map((v) => `${v.id}: ${v.nodes[0]?.target.join(' ')}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
