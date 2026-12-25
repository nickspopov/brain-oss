// The sender page /secrets/:id (src/secrets, design §6) on jsdom with a fake server: the strict .env paste parser,
// the button that restates the destination, the re-fetch refusal when receiver, names or state changed, the neutral
// answers, Decline; and the bundle's source never uses an HTML sink.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, Call } from '../src/secrets/api';
import { looksLikeEnv, parseEnv } from '../src/secrets/env';
import { buttonLabel, changed, channelIdFrom, mount, type ChannelView, type Party } from '../src/secrets/page';

/** The one page for every not_found (design §6 addendum, v0.6.1). */
const GONE = 'This link does not work any more: it expired, was used, or is wrong. Ask the agent for a new one.' + 'Open Brain';

const ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const AGENT: Party = { name: 'test-agent', display_name: 'Test Agent', kind: 'agent', external: false, manager: 'alice', owner_label: null };
const view = (over: Partial<ChannelView> = {}): ChannelView => ({
  channel_id: ID,
  state: 'open',
  role: 'sender',
  receiver: AGENT,
  sender: { name: 'bob', display_name: 'Bob', kind: 'human', external: false, manager: null, owner_label: null },
  names: ['DUMMY_KEY', 'DUMMY_TOKEN'],
  pubkey: 'X9R2M7XkP8p7rRv75CT-rLF12dTUow8Wbb0wY28LRGs',
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  ...over,
});

type Answer = ApiResult<unknown>;
function fakeServer(gets: (ChannelView | Answer)[], other: Record<string, Answer> = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const call = (async (op: string, input: object) => {
    calls.push({ op, input: input as Record<string, unknown> });
    if (op === 'secret_get') {
      const g = gets.length > 1 ? gets.shift()! : gets[0]!;
      return 'ok' in g ? g : { ok: true, result: structuredClone(g) };
    }
    return other[op] ?? { ok: true, result: op === 'secret_send' ? { state: 'accepted' } : { state: 'closed', outcome: 'declined' } };
  }) as Call;
  return { call, calls, sent: () => calls.filter((c) => c.op === 'secret_send') };
}

const seal = vi.fn(async () => ({ enc: 'E'.repeat(43), ct: 'C'.repeat(40) }));

async function page(gets: (ChannelView | Answer)[], other: Record<string, Answer> = {}) {
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  const s = fakeServer(gets, other);
  await mount(root, { call: s.call, channelId: ID, seal });
  return { root, ...s };
}

const fields = (root: HTMLElement) => [...root.querySelectorAll<HTMLInputElement>('input')];
const button = (root: HTMLElement, name: RegExp) => [...root.querySelectorAll('button')].find((b) => name.test(b.textContent ?? ''))!;
const fill = (root: HTMLElement, ...values: string[]) => fields(root).forEach((f, i) => (f.value = values[i] ?? ''));
const flush = () => new Promise((r) => setTimeout(r, 0));
function paste(target: HTMLInputElement, data: string): boolean {
  const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(ev, 'clipboardData', { value: { getData: (t: string) => (t === 'text/plain' ? data : '') } });
  return target.dispatchEvent(ev);
}

afterEach(() => {
  document.body.replaceChildren();
  seal.mockClear();
});

describe('.env paste parser (the CLI rule)', () => {
  it("accepts NAME='value' lines with one trailing newline", () => {
    const r = parseEnv("DUMMY_KEY='dummy-value-0001'\nDUMMY_TOKEN='a b=c \"d\" $e'\n");
    expect(r.ok && [...r.values]).toEqual([
      ['DUMMY_KEY', 'dummy-value-0001'],
      ['DUMMY_TOKEN', 'a b=c "d" $e'],
    ]);
    expect(parseEnv("A='x'").ok).toBe(true);
    expect(parseEnv(`A='${'x'.repeat(16 * 1024)}'`).ok).toBe(true);
  });

  it('refuses anything else, by line number, never echoing the value', () => {
    const cases: [string, number][] = [
      ['A="dummy-value"', 1],
      ["A='dummy-value'\n\nB='x'", 2],
      ["# comment\nA='x'", 1],
      ["export A='dummy-value'", 1],
      ["A = 'dummy-value'", 1],
      ["A='dummy-value'\r\n", 1],
      ["A='dummy\tvalue'", 1],
      ["A='dummy\u0000value'", 1],
      ["A='dummy\u0085value'", 1],
      ["A='it's'", 1],
      ["A='x'\nA='y'", 2],
      ["A=''", 1],
      [`A='${'x'.repeat(16 * 1024 + 1)}'`, 1],
      ["A='\ud800dummy'", 1],
      ["lower='dummy-value'", 1],
      ["A='x'\n\n", 2],
    ];
    for (const [input, line] of cases) {
      const r = parseEnv(input);
      expect(r.ok, JSON.stringify(input)).toBe(false);
      if (!r.ok) {
        expect(r.line, JSON.stringify(input)).toBe(line);
        expect(r.reason).not.toContain('dummy');
      }
    }
  });

  it('only a paste whose first line starts NAME= with a quote is taken as .env', () => {
    expect(looksLikeEnv("DUMMY_KEY='x'")).toBe(true);
    expect(looksLikeEnv('ZHVtbXk=')).toBe(false);
    expect(looksLikeEnv('dummy-value-0001')).toBe(false);
  });
});

describe('sender page', () => {
  it('shows the canonical receiver first, then the names, time left and state; masked fields outside any form', async () => {
    const { root } = await page([view({ receiver: { ...AGENT, external: true, owner_label: 'Erin' } })]);
    const text = root.textContent ?? '';
    expect(text.indexOf('test-agent')).toBeLessThan(text.indexOf('DUMMY_KEY'));
    expect(root.querySelector('.sp-badge')?.textContent).toBe('External · Erin');
    expect(text).toContain('Test Agent · agent · Managed by alice');
    expect(text).toMatch(/\d+ min \d+ s left · Waiting for you/);
    expect(text).toContain('Encrypted in this browser for test-agent. Brain stores only the names and who sent them.');
    expect(text).toContain('Clipboard history and browser extensions can keep what you paste.');
    expect(text).toContain('Single-line values only in v1; multi-line (PEM, JSON keys) planned for v2 via --value-file and a textarea, files: sink only.');
    expect(root.querySelector('form')).toBeNull();
    const fs = fields(root);
    expect(fs).toHaveLength(2);
    for (const f of fs) {
      expect(f.type).toBe('password');
      expect(f.closest('form')).toBeNull();
      for (const [k, v] of Object.entries({ autocomplete: 'off', 'data-1p-ignore': '', 'data-lpignore': 'true', 'data-bwignore': '', 'data-form-type': 'other' })) expect(f.getAttribute(k), k).toBe(v);
    }
    expect([...root.querySelectorAll('label')].map((l) => [l.textContent, (l as HTMLLabelElement).htmlFor])).toEqual([
      ['DUMMY_KEY', fs[0]!.id],
      ['DUMMY_TOKEN', fs[1]!.id],
    ]);
  });

  it('the button restates the destination from the canonical receiver', () => {
    expect(buttonLabel(2, AGENT)).toBe('Send 2 secrets to test-agent (agent, internal)');
    expect(buttonLabel(1, { ...AGENT, external: true, owner_label: 'Erin' })).toBe('Send 1 secret to test-agent (agent, external)');
    expect(buttonLabel(3, { ...AGENT, name: 'alice', kind: 'human' })).toBe('Send 3 secrets to alice (person, internal)');
  });

  it('renders server strings as text, never as markup', async () => {
    const { root } = await page([view({ receiver: { ...AGENT, display_name: '<img src=x onerror=alert(1)>' } })]);
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('send: re-fetches, seals for the shown receiver and names, sends, clears every field and says Sent.', async () => {
    const { root, calls, sent } = await page([view()]);
    fill(root, 'dummy-value-0001', 'dummy-value-0002');
    const inputs = fields(root);
    button(root, /^Send 2 secrets to test-agent \(agent, internal\)$/).click();
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(calls.map((c) => c.op)).toEqual(['secret_get', 'secret_get', 'secret_send']);
    expect(seal).toHaveBeenCalledWith({ channelId: ID, receiver: 'test-agent', names: ['DUMMY_KEY', 'DUMMY_TOKEN'], pubkey: view().pubkey, values: expect.any(Map) });
    expect(sent()[0]!.input).toEqual({ channel_id: ID, receiver: 'test-agent', names: ['DUMMY_KEY', 'DUMMY_TOKEN'], enc: 'E'.repeat(43), ct: 'C'.repeat(40) });
    await vi.waitFor(() => expect(root.querySelector('h1')?.textContent).toBe('Sent.'));
    expect(inputs.every((i) => i.value === '')).toBe(true);
    expect(fields(root)).toHaveLength(0);
    expect(root.textContent).not.toContain('dummy-value');
  });

  const changes: [string, Partial<ChannelView>][] = [
    ['receiver', { receiver: { ...AGENT, name: 'other-agent' } }],
    ['receiver turned external', { receiver: { ...AGENT, external: true } }],
    ['receiver owner label', { receiver: { ...AGENT, owner_label: 'Erin' } }],
    ['receiver kind', { receiver: { ...AGENT, kind: 'human' } }],
    ['names', { names: ['DUMMY_KEY', 'DUMMY_OTHER'] }],
    ['name order', { names: ['DUMMY_TOKEN', 'DUMMY_KEY'] }],
    ['state', { state: 'accepted' }],
    ['key', { pubkey: 'Y'.repeat(43) }],
  ];
  for (const [what, over] of changes) {
    it(`refuses to seal when the re-fetched ${what} changed; nothing is sent and the fields are cleared`, async () => {
      const { root, sent } = await page([view(), view(over)]);
      fill(root, 'dummy-value-0001', 'dummy-value-0002');
      button(root, /^Send/).click();
      await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toBe('This request changed since the page loaded. Nothing was sent. Reload the page to see it.'));
      expect(seal).not.toHaveBeenCalled();
      expect(sent()).toHaveLength(0);
      expect(fields(root).every((f) => f.value === '')).toBe(true);
      expect(button(root, /^Send/).disabled).toBe(true);
    });
  }

  it('the change check itself: equal views are unchanged', () => {
    expect(changed(view(), view())).toBe(false);
    expect(changed(view(), view({ role: 'receiver' }))).toBe(true);
  });

  it('an empty field or a value with a line break is refused before anything is fetched or sealed', async () => {
    const { root, calls } = await page([view()]);
    fill(root, 'dummy-value-0001', '');
    button(root, /^Send/).click();
    await flush();
    expect(root.querySelector('[role=alert]')?.textContent).toBe('DUMMY_TOKEN is empty.');
    fields(root)[1]!.value = 'dummy\u0000value';
    button(root, /^Send/).click();
    await flush();
    expect(root.querySelector('[role=alert]')?.textContent).toBe('DUMMY_TOKEN has a line break or another control character.');
    expect(calls.map((c) => c.op)).toEqual(['secret_get']);
  });

  it('a pasted .env fills the requested fields; one unrequested name fills nothing', async () => {
    const { root } = await page([view()]);
    const [a, b] = fields(root) as [HTMLInputElement, HTMLInputElement];
    expect(paste(b, "DUMMY_KEY='dummy-value-0001'\nDUMMY_TOKEN='dummy-value-0002'\n")).toBe(false);
    expect([a.value, b.value]).toEqual(['dummy-value-0001', 'dummy-value-0002']);
    fill(root, '', '');
    paste(a, "DUMMY_KEY='dummy-value-0001'\nDUMMY_EXTRA='dummy-value-0003'\n");
    expect([a.value, b.value]).toEqual(['', '']);
    expect(root.querySelector('[role=alert]')?.textContent).toBe('Line 2 names a secret this request did not ask for; nothing was filled.');
    paste(a, "DUMMY_KEY='dummy-value-0001'\nDUMMY_TOKEN=\"dummy-value-0002\"\n");
    expect([a.value, b.value]).toEqual(['', '']);
    expect(root.querySelector('[role=alert]')?.textContent).toBe("Line 2 is not NAME='value'; nothing was filled.");
    // A plain value is pasted as is (the browser's default); one with a line break is refused, not flattened.
    expect(paste(a, 'dummy-value-0001')).toBe(true);
    expect(paste(a, '-----dummy-----\nnot a key\n')).toBe(false);
    expect(a.value).toBe('');
    expect(root.querySelector('[role=alert]')?.textContent).toBe('The pasted value has a line break and was not filled: single-line values only (see the note above).');
  });

  it('an expired or used link, a request never opened and one for someone else render the same page, word for word', async () => {
    // The server answers not_found for all of them (to the pair and to outsiders alike); the page must not tell them apart.
    const pages = await Promise.all(
      [[{ ok: false, status: 404, code: 'not_found' } as Answer], [view({ role: 'receiver' })], [{ ok: false, status: 404, code: 'not_found' } as Answer]].map(async (gets) => (await page(gets)).root.innerHTML),
    );
    const bad = document.createElement('div');
    await mount(bad, { call: fakeServer([view()]).call, channelId: channelIdFrom('/secrets/short') });
    expect(new Set([...pages, bad.innerHTML]).size).toBe(1);
    expect(bad.textContent).toBe(GONE);
  });

  it('not the sender, gone, or a bad id: one neutral answer; no session: a sign-in link back here', async () => {
    for (const gets of [[view({ role: 'receiver' })], [{ ok: false, status: 404, code: 'not_found' } as Answer]]) {
      const { root } = await page(gets);
      expect(root.textContent).toBe(GONE);
    }
    const root = document.createElement('div');
    await mount(root, { call: fakeServer([view()]).call, channelId: channelIdFrom('/secrets/short') });
    expect(root.textContent).toBe(GONE);
    expect(channelIdFrom(`/secrets/${ID}`)).toBe(ID);
    const { root: r2 } = await page([{ ok: false, status: 401, code: 'unauthenticated' }]);
    expect(r2.querySelector('a')?.getAttribute('href')).toBe(`/login?next=%2Fsecrets%2F${ID}`);
  });

  it('a request that is no longer open shows its state without fields', async () => {
    const { root } = await page([view({ state: 'accepted' })]);
    expect(fields(root)).toHaveLength(0);
    expect(root.textContent).toContain('Sent, not collected yet');
  });

  it('Decline closes the request as the sender', async () => {
    const { root, calls } = await page([view()]);
    fill(root, 'dummy-value-0001', '');
    button(root, /^Decline$/).click();
    await vi.waitFor(() => expect(root.querySelector('h1')?.textContent).toBe('Declined.'));
    expect(calls.at(-1)).toEqual({ op: 'secret_cancel', input: { channel_id: ID } });
  });

  it('a send that the server refuses as already sent says so and sends nothing more', async () => {
    const { root, sent } = await page([view()], { secret_send: { ok: false, status: 409, code: 'conflict' } });
    fill(root, 'dummy-value-0001', 'dummy-value-0002');
    button(root, /^Send/).click();
    await vi.waitFor(() => expect(root.textContent).toBe('This request was already answered. Nothing more was sent.'));
    expect(sent()).toHaveLength(1);
  });
});

describe('the page drops every value when its flow ends or the page goes away', () => {
  const filled = async (gets: (ChannelView | Answer)[], other: Record<string, Answer> = {}) => {
    const p = await page(gets, other);
    fill(p.root, 'dummy-value-0001', 'dummy-value-0002');
    return { ...p, inputs: fields(p.root) };
  };
  const emptyAndOff = (inputs: HTMLInputElement[]) => {
    expect(inputs.map((i) => i.value)).toEqual(['', '']);
    expect(inputs.every((i) => i.disabled)).toBe(true);
  };
  afterEach(() => vi.useRealTimers());

  it('pagehide clears every field; a later Send has nothing to send', async () => {
    const { root, inputs, calls } = await filled([view()]);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(inputs.map((i) => i.value)).toEqual(['', '']);
    button(root, /^Send/).click();
    await flush();
    expect(root.querySelector('[role=alert]')?.textContent).toBe('DUMMY_KEY is empty.');
    expect(calls.map((c) => c.op)).toEqual(['secret_get']);
  });

  it('a page restored from the back/forward cache shows empty fields, never restored values', async () => {
    const { inputs } = await filled([view()]);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(inputs.map((i) => i.value)).toEqual(['', '']);
  });

  it('the request expiring while the page is open clears and disables the fields, Send and Decline', async () => {
    vi.useFakeTimers();
    const { root, inputs, calls } = await filled([view({ expires_at: new Date(Date.now() + 5_000).toISOString() })]);
    vi.advanceTimersByTime(6_000);
    emptyAndOff(inputs);
    expect(root.querySelector('[role=alert]')?.textContent).toBe('This request has expired.');
    expect(button(root, /^Send/).disabled).toBe(true);
    expect(button(root, /^Decline$/).disabled).toBe(true);
    expect(calls.map((c) => c.op)).toEqual(['secret_get']);
  });

  it('an expiry while Send is in flight sends nothing', async () => {
    vi.useFakeTimers();
    let release = () => {};
    seal.mockImplementationOnce(() => new Promise((r) => (release = () => r({ enc: 'E'.repeat(43), ct: 'C'.repeat(40) }))));
    const { root, inputs, sent } = await filled([view({ expires_at: new Date(Date.now() + 5_000).toISOString() })]);
    button(root, /^Send/).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(seal).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(6_000);
    release();
    await vi.advanceTimersByTimeAsync(0);
    emptyAndOff(inputs);
    expect(button(root, /^Send/).disabled).toBe(true);
    expect(button(root, /^Decline$/).disabled).toBe(true);
    expect(sent()).toHaveLength(0);
    expect((seal.mock.calls[0] as unknown as [{ values: Map<string, string> }])[0].values.size).toBe(0);
  });

  const notFound: Answer = { ok: false, status: 404, code: 'not_found' };
  const terminal: [string, (ChannelView | Answer)[], Record<string, Answer>, 'Send' | 'Decline', string][] = [
    ['the re-fetch answers not available', [view(), notFound], {}, 'Send', GONE],
    ['the re-fetch answers no session', [view(), { ok: false, status: 401, code: 'unauthenticated' }], {}, 'Send', 'Sign in to answer this request.Sign in'],
    ['the send answers not available', [view()], { secret_send: notFound }, 'Send', GONE],
    ['the send answers already answered (conflict)', [view()], { secret_send: { ok: false, status: 409, code: 'conflict' } }, 'Send', 'This request was already answered. Nothing more was sent.'],
    ['the re-fetched request changed', [view(), view({ names: ['DUMMY_KEY', 'DUMMY_OTHER'] })], {}, 'Send', 'This request changed since the page loaded. Nothing was sent. Reload the page to see it.'],
    ['the send is refused as changed', [view()], { secret_send: { ok: false, status: 400, code: 'invalid_input' } }, 'Send', 'This request changed since the page loaded. Nothing was sent. Reload the page to see it.'],
    ['the decline answers not available', [view()], { secret_cancel: notFound }, 'Decline', GONE],
    ['the decline answers already answered', [view()], { secret_cancel: { ok: false, status: 409, code: 'conflict' } }, 'Decline', 'This request was already answered. Nothing more was sent.'],
  ];
  for (const [what, gets, other, press, says] of terminal) {
    it(`${what}: every field is cleared and turned off`, async () => {
      const { root, inputs } = await filled(gets, other);
      button(root, press === 'Send' ? /^Send/ : /^Decline$/).click();
      await vi.waitFor(() => expect((root.querySelector('[role=alert]') ?? root).textContent).toBe(says));
      emptyAndOff(inputs);
      if (fields(root).length > 0) expect(button(root, /^Send/).disabled).toBe(true);
      for (const c of seal.mock.calls as unknown as [{ values: Map<string, string> }][]) expect(c[0].values.size).toBe(0);
    });
  }

  it('this browser failing to encrypt ends the flow here: fields cleared and off, Send off', async () => {
    seal.mockRejectedValueOnce(new Error('no X25519'));
    const { root, inputs, sent } = await filled([view()]);
    button(root, /^Send/).click();
    await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toBe('This browser could not encrypt the values. Use the brain CLI instead.'));
    emptyAndOff(inputs);
    expect(button(root, /^Send/).disabled).toBe(true);
    expect(sent()).toHaveLength(0);
  });

  it('a failure worth retrying keeps the fields for another try', async () => {
    const { root, inputs } = await filled([view()], { secret_send: { ok: false, status: 0, code: 'network' } });
    button(root, /^Send/).click();
    await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toBe('Could not send. Try again.'));
    expect(inputs.map((i) => [i.value, i.disabled])).toEqual([
      ['dummy-value-0001', false],
      ['dummy-value-0002', false],
    ]);
    expect(button(root, /^Send/).disabled).toBe(false);
  });

  it('after a send the page says the receiver installs and confirms on its side, not that it is installed', async () => {
    const { root } = await filled([view()]);
    button(root, /^Send/).click();
    await vi.waitFor(() => expect(root.querySelector('h1')?.textContent).toBe('Sent.'));
    expect(root.textContent).toBe("Sent.Sent 2 secrets to test-agent (agent, internal).The receiver installs it and confirms on its side; this page can't see that.");
  });
});

describe('the sender bundle source', () => {
  const dir = path.resolve(import.meta.dirname, '../src/secrets');
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  it('has no HTML sinks, no eval and imports nothing outside itself but @hpke/core', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment|srcdoc|\beval\(|new Function/);
      for (const m of src.matchAll(/^import\s.*?from\s+'([^']+)'/gm)) expect(m[1], `${f} imports ${m[1]}`).toMatch(/^(\.\/[\w-]+|@hpke\/core)$/);
      for (const m of src.matchAll(/^import\s+'([^']+)'/gm)) expect(m[1], `${f} imports ${m[1]}`).toMatch(/^\.\/[\w-]+\.css$/);
    }
  });
});
