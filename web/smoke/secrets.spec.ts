// Playwright smoke of the secret sender page /secrets/:id (design §6, §8) against the real server and the built bundle:
// an agent (token) opens a channel via REST with a WebCrypto X25519 key; a person signs in from the page, sees the
// receiver and names, fills dummy values and sends; the agent opens the ciphertext with @hpke/core → exactly the values.
// The page's own CSP: no violations, Trusted Types enforced. A changed request is refused before sealing; Decline closes
// it; the Today card lists the request for its sender only. Expiry on the page and leaving it drop the values. The value canary and the ciphertext end up in no server log
// line and not in the DB (the smoke server's /api/smoke-scan).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const ALICE_PASSWORD = 'correct-horse-battery-staple';

function state(): { origin: string; tokens: Record<string, string>; passwords: Record<string, string> } {
  const p = process.env.SMOKE_STATE;
  if (!p) throw new Error('SMOKE_STATE is not set');
  return JSON.parse(fs.readFileSync(p, 'utf8')) as { origin: string; tokens: Record<string, string>; passwords: Record<string, string> };
}

/** The agent's side: REST with its token, the way the `brain secret` CLI does it. */
async function agent<T>(request: APIRequestContext, op: string, input: object): Promise<T> {
  const s = state();
  const res = await request.post(`${s.origin}/api/v1/ops/${op}`, { headers: { Authorization: `Bearer ${s.tokens['alice-assistant']}` }, data: input });
  const body = (await res.json()) as { ok: boolean; result: T; error?: { code: string } };
  expect(body.ok, `${op}: ${body.error?.code}`).toBe(true);
  return body.result;
}

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const NAMES = ['DUMMY_KEY', 'DUMMY_TOKEN'];

/** A channel from alice-assistant to alice, with a fresh non-extractable X25519 key pair. */
async function openChannel(request: APIRequestContext): Promise<{ id: string; keys: CryptoKeyPair }> {
  const keys = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  const pubkey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url');
  const r = await agent<{ channel_id: string; url: string }>(request, 'secret_open', { pubkey, names: NAMES, sender: 'alice', ttl_seconds: 600 });
  expect(r.url).toBe(`${state().origin}/secrets/${r.channel_id}`);
  return { id: r.channel_id, keys };
}

/** Opens the drop with the receiver's key; info and aad built here independently of the page's code. */
async function openDrop(id: string, keys: CryptoKeyPair, enc: string, ct: string): Promise<Record<string, string>> {
  const info = new TextEncoder().encode(`brain-secret/v1${id}`);
  const aad = new TextEncoder().encode(JSON.stringify({ channel_id: id, names: [...NAMES].sort(), receiver: 'alice-assistant', v: 1 }));
  const pt = await suite.open({ recipientKey: keys, enc: Buffer.from(enc, 'base64url'), info }, Buffer.from(ct, 'base64url'), aad);
  return JSON.parse(new TextDecoder().decode(pt)) as Record<string, string>;
}

async function signIn(page: Page, name: string, password: string): Promise<void> {
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function login(page: Page, name: string, password: string): Promise<void> {
  await page.goto('/login');
  await signIn(page, name, password);
  await expect(page.getByRole('button', { name: /^Account menu/ })).toBeVisible();
}

/** CSP violations as the page reports them (event) and as the console shows them. */
async function watchCsp(page: Page): Promise<() => Promise<string[]>> {
  const consoleSeen: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Trusted Type/i.test(m.text())) consoleSeen.push(m.text());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  return async () => [...consoleSeen, ...(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []))];
}

async function scan(request: APIRequestContext, needle: string): Promise<{ log: boolean; db: boolean; log_lines: number }> {
  return (await (await request.post(`${state().origin}/api/smoke-scan`, { data: { needle } })).json()) as { log: boolean; db: boolean; log_lines: number };
}

test('an agent asks, the person sends from the page, the agent opens exactly the values; strict CSP, no trace of the values', async ({ page, request }) => {
  const violations = await watchCsp(page);
  const { id, keys } = await openChannel(request);
  const tag = randomBytes(6).toString('hex');
  const values = { DUMMY_KEY: `dummy-value-canary-${tag}-1`, DUMMY_TOKEN: `dummy-value-canary-${tag}-2` };

  // No session: a sign-in link that comes back here.
  const res = await page.goto(`/secrets/${id}`);
  const csp = res!.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("require-trusted-types-for 'script'; trusted-types 'none'");
  expect(csp).toMatch(/script-src http:\/\/127\.0\.0\.1:\d+\/assets\/secrets-[\w-]+\.js;/);
  expect(res!.headers()['cache-control']).toBe('no-store');
  await page.getByText('Sign in to answer this request.').waitFor();
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/login\?next=%2Fsecrets%2F/);
  await signIn(page, 'alice', ALICE_PASSWORD);
  await expect(page).toHaveURL(new RegExp(`/secrets/${id}$`));

  // The canonical receiver first, then the names.
  const to = page.getByRole('region', { name: 'To' });
  await expect(to).toContainText('alice-assistant');
  await expect(page.getByRole('region', { name: 'Names' })).toContainText('DUMMY_KEY');
  await expect(page.getByText('Encrypted in this browser for alice-assistant. Brain stores only the names and who sent them.')).toBeVisible();
  await page.getByLabel('DUMMY_KEY').fill(values.DUMMY_KEY);
  await page.getByLabel('DUMMY_TOKEN').fill(values.DUMMY_TOKEN);
  await page.getByRole('button', { name: 'Send 2 secrets to alice-assistant (agent, internal)' }).click();
  await expect(page.getByRole('heading', { name: 'Sent.' })).toBeVisible();
  await expect(page.locator('input')).toHaveCount(0);

  const drop = await agent<{ state: string; enc: string; ct: string; sender: string; names: string[] }>(request, 'secret_wait', { channel_id: id, wait_seconds: 20 });
  expect(drop).toMatchObject({ state: 'delivered', sender: 'alice', names: NAMES });
  expect(await openDrop(id, keys, drop.enc, drop.ct)).toEqual(values);
  await agent(request, 'secret_ack', { channel_id: id, outcome: 'installed', sink: 'env' });

  expect(await violations(), 'CSP violations').toEqual([]);
  // Trusted Types are enforced: an HTML sink throws (and that is the one violation reported).
  expect(await page.evaluate(() => {
    try {
      document.body.innerHTML = '<b>x</b>';
      return 'assigned';
    } catch (e) {
      return (e as Error).name;
    }
  })).toBe('TypeError');
  await expect.poll(async () => (await violations()).some((v) => /trusted-types|Trusted Type/i.test(v))).toBe(true);

  // The bundle the page ran has no HTML sinks.
  const dist = path.resolve(import.meta.dirname, '../dist/assets');
  const bundle = fs.readdirSync(dist).filter((f) => /^secrets-.*\.js$/.test(f));
  expect(bundle).toHaveLength(1);
  expect(fs.readFileSync(path.join(dist, bundle[0]!), 'utf8')).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);

  for (const needle of [values.DUMMY_KEY, values.DUMMY_TOKEN, `dummy-value-canary-${tag}`, drop.ct.slice(0, 40)]) {
    const found = await scan(request, needle);
    expect(found.log_lines).toBeGreaterThan(0);
    expect(found, needle.slice(0, 20)).toMatchObject({ log: false, db: false });
  }
});

test('a request that changed since the page loaded is refused before sealing; nothing is sent', async ({ page, request }) => {
  const { id } = await openChannel(request);
  await login(page, 'alice', ALICE_PASSWORD);
  let gets = 0;
  const sends: string[] = [];
  await page.route('**/api/v1/ops/secret_get', async (route) => {
    gets++;
    const real = await route.fetch();
    if (gets < 2) return route.fulfill({ response: real });
    const body = (await real.json()) as { result: { receiver: { name: string } } };
    body.result.receiver.name = 'someone-else';
    return route.fulfill({ response: real, json: body });
  });
  await page.route('**/api/v1/ops/secret_send', async (route) => {
    sends.push(route.request().url());
    return route.abort();
  });
  await page.goto(`/secrets/${id}`);
  await page.getByLabel('DUMMY_KEY').fill('dummy-value-0001');
  await page.getByLabel('DUMMY_TOKEN').fill('dummy-value-0002');
  await page.getByRole('button', { name: /^Send 2 secrets/ }).click();
  await expect(page.getByRole('alert')).toHaveText('This request changed since the page loaded. Nothing was sent. Reload the page to see it.');
  expect(gets).toBe(2);
  expect(sends).toEqual([]);
  await expect(page.getByLabel('DUMMY_KEY')).toHaveValue('');
  expect((await agent<{ state: string }>(request, 'secret_wait', { channel_id: id, wait_seconds: 0 })).state).toBe('open');
  await agent(request, 'secret_cancel', { channel_id: id });
});

test('Today lists the request for its sender only; Send opens the page; Decline closes it', async ({ browser, page, request }) => {
  const { id } = await openChannel(request);
  // Someone else (a person who could mail the agent too) has no card for it.
  const other = await browser.newPage();
  const listed = other.waitForResponse((r) => r.url().endsWith('/api/v1/ops/secret_list'));
  await login(other, 'bob', state().passwords.bob!);
  await listed;
  const otherList = await other.request.post(`${state().origin}/api/v1/ops/secret_list`, { headers: { 'X-Brain-Client': 'brain-web', Origin: state().origin }, data: {} });
  expect(((await otherList.json()) as { result: { channels: unknown[] } }).result.channels).toEqual([]);
  await expect(other.getByRole('heading', { name: /Secret requests/ })).toHaveCount(0);
  await other.close();

  await login(page, 'alice', ALICE_PASSWORD);
  const card = page.locator('section', { has: page.getByRole('heading', { name: /Secret requests/ }) });
  const row = card.getByRole('listitem').filter({ has: page.locator(`a[href="/secrets/${id}"]`) });
  await expect(row).toContainText('For alice-assistant');
  await expect(row).toContainText('DUMMY_KEY, DUMMY_TOKEN');
  await row.getByRole('link', { name: 'Send' }).click();
  await expect(page).toHaveURL(new RegExp(`/secrets/${id}$`));
  await expect(page.getByRole('region', { name: 'To' })).toContainText('alice-assistant');
  await page.getByRole('button', { name: 'Decline' }).click();
  await expect(page.getByRole('heading', { name: 'Declined.' })).toBeVisible();
  expect((await agent<{ state: string }>(request, 'secret_wait', { channel_id: id, wait_seconds: 0 })).state).toBe('declined');
  const relisted = page.waitForResponse((r) => r.url().endsWith('/api/v1/ops/secret_list'));
  await page.goto('/');
  await relisted;
  await expect(page.locator(`a[href="/secrets/${id}"]`)).toHaveCount(0);
});

test('the request expiring while the page is open empties and disables the fields', async ({ page, request }) => {
  const { id } = await openChannel(request);
  await login(page, 'alice', ALICE_PASSWORD);
  await page.clock.install();
  await page.goto(`/secrets/${id}`);
  const fields = [page.getByLabel('DUMMY_KEY'), page.getByLabel('DUMMY_TOKEN')];
  await fields[0]!.fill('dummy-value-0001');
  await fields[1]!.fill('dummy-value-0002');
  // The channel's TTL is 600 s: past it on the page's clock, while the server still holds it open.
  await page.clock.fastForward('10:30');
  await expect(page.getByRole('alert')).toHaveText('This request has expired.');
  for (const f of fields) {
    await expect(f).toHaveValue('');
    await expect(f).toBeDisabled();
  }
  await expect(page.getByRole('button', { name: /^Send 2 secrets/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Decline' })).toBeDisabled();
  await agent(request, 'secret_cancel', { channel_id: id });
});

test('leaving the page and coming back shows empty fields', async ({ page, request }) => {
  const { id } = await openChannel(request);
  await login(page, 'alice', ALICE_PASSWORD);
  await page.goto(`/secrets/${id}`);
  const fields = [page.getByLabel('DUMMY_KEY'), page.getByLabel('DUMMY_TOKEN')];
  await fields[0]!.fill('dummy-value-0001');
  await fields[1]!.fill('dummy-value-0002');
  await page.goto('/api/smoke-ready');
  await page.goBack();
  await expect(page.getByRole('region', { name: 'To' })).toContainText('alice-assistant');
  for (const f of fields) await expect(f).toHaveValue('');
  // Chromium keeps this page out of the back/forward cache (its answer is no-store), so this is a fresh load; the
  // pageshow-persisted path is covered by the unit test.
  await agent(request, 'secret_cancel', { channel_id: id });
});

test('a used or expired link and an unknown id show the same "ask for a new one" page', async ({ page, request }) => {
  const { id } = await openChannel(request);
  await agent(request, 'secret_cancel', { channel_id: id });
  await login(page, 'alice', ALICE_PASSWORD);
  const GONE = 'This link does not work any more: it expired, was used, or is wrong. Ask the agent for a new one.';
  await page.goto(`/secrets/${id}`);
  await expect(page.locator('body')).toContainText(GONE);
  const used = await page.locator('body').innerHTML();
  await page.goto(`/secrets/${'A'.repeat(22)}`);
  await expect(page.locator('body')).toContainText(GONE);
  expect(await page.locator('body').innerHTML()).toBe(used);
  // A mangled link: the same page (status 404), not raw JSON, still under the strict CSP.
  const violations = await watchCsp(page);
  const mangled = await page.goto('/secrets/not-a-real-link');
  expect(mangled!.status()).toBe(404);
  expect(mangled!.headers()['content-security-policy']).toContain("default-src 'none'");
  await expect(page.locator('body')).toContainText(GONE);
  expect(await page.locator('body').innerHTML()).toBe(used);
  expect(await violations()).toEqual([]);
});
