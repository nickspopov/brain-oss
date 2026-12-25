// The sender page `/secrets/:id` (design §6): who receives first, then the names, time left and state; one masked
// field per name; a pasted `.env` fills the fields; the button restates the destination; Send re-fetches the channel,
// refuses if it changed, seals in this browser and clears every field. Every end of the flow (expiry, a terminal error)
// and pagehide clear the fields the same way; where the page stays, they are turned off. Plain DOM: every server string goes in through
// text nodes, never HTML (the page's CSP enforces Trusted Types with no policy).
import type { ApiResult, Call } from './api';
import { looksLikeEnv, parseEnv, valueProblem } from './env';
import { seal as sealValues, type SealInput } from './seal';

export interface Party {
  name: string;
  display_name: string;
  kind: 'human' | 'agent';
  external: boolean;
  manager: string | null;
  owner_label: string | null;
}

export interface ChannelView {
  channel_id: string;
  state: 'open' | 'accepted' | 'delivered';
  role: 'receiver' | 'sender';
  receiver: Party;
  sender: Party;
  names: string[];
  pubkey: string;
  expires_at: string;
}

const KIND: Record<Party['kind'], string> = { agent: 'agent', human: 'person' };
const destination = (n: number, r: Party): string => `${n} ${n === 1 ? 'secret' : 'secrets'} to ${r.name} (${KIND[r.kind]}, ${r.external ? 'external' : 'internal'})`;

export const text = {
  title: 'Send secrets',
  to: 'To',
  names: 'Names',
  external: 'External',
  managedBy: (m: string) => `Managed by ${m}`,
  kind: KIND,
  state: { open: 'Waiting for you', accepted: 'Sent, not collected yet', delivered: 'Collected by the receiver' } as Record<ChannelView['state'], string>,
  timeLeft: (t: string) => `${t} left`,
  encrypted: (r: string) => `Encrypted in this browser for ${r}. Brain stores only the names and who sent them.`,
  clipboard: 'Clipboard history and browser extensions can keep what you paste.',
  pasteHint: "You can paste NAME='value' lines into any field.",
  singleLine: 'Single-line values only in v1; multi-line (PEM, JSON keys) planned for v2 via --value-file and a textarea, files: sink only.',
  multiLine: 'The pasted value has a line break and was not filled: single-line values only (see the note above).',
  send: (n: number, r: Party) => `Send ${destination(n, r)}`,
  sentTo: (n: number, r: Party) => `Sent ${destination(n, r)}.`,
  decline: 'Decline',
  sent: 'Sent.',
  notInstalled: "The receiver installs it and confirms on its side; this page can't see that.",
  declined: 'Declined.',
  // The one answer for every not_found (expired, used, never existed, not yours): it reveals nothing to outsiders.
  notAvailable: 'This link does not work any more: it expired, was used, or is wrong. Ask the agent for a new one.',
  openBrain: 'Open Brain',
  expired: 'This request has expired.',
  signIn: 'Sign in to answer this request.',
  signInLink: 'Sign in',
  changed: 'This request changed since the page loaded. Nothing was sent. Reload the page to see it.',
  alreadyAnswered: 'This request was already answered. Nothing more was sent.',
  failed: 'Could not send. Try again.',
  declineFailed: 'Could not decline. Try again.',
  cannotSeal: 'This browser could not encrypt the values. Use the brain CLI instead.',
  valueProblem: (name: string, p: string) => `${name} ${p}.`,
  envProblem: (line: number | null, reason: string) => `${line === null ? 'The pasted text' : `Line ${line}`} ${reason}; nothing was filled.`,
  envUnrequested: (line: number) => `Line ${line} names a secret this request did not ask for; nothing was filled.`,
  filled: (n: number) => `Filled ${n} ${n === 1 ? 'field' : 'fields'} from the pasted lines.`,
};

export const buttonLabel = (n: number, r: Party): string => text.send(n, r);

const ID_RE = /^\/secrets\/([A-Za-z0-9_-]{22})$/;
export const channelIdFrom = (pathname: string): string | null => ID_RE.exec(pathname)?.[1] ?? null;

function sameParty(a: Party, b: Party): boolean {
  return a.name === b.name && a.display_name === b.display_name && a.kind === b.kind && a.external === b.external && a.manager === b.manager && a.owner_label === b.owner_label;
}

/** Whether the channel the sender is about to answer differs from the one shown: receiver, names, state or key. */
export function changed(shown: ChannelView, fresh: ChannelView): boolean {
  return (
    fresh.channel_id !== shown.channel_id ||
    fresh.role !== 'sender' ||
    fresh.state !== shown.state ||
    fresh.pubkey !== shown.pubkey ||
    !sameParty(shown.receiver, fresh.receiver) ||
    fresh.names.length !== shown.names.length ||
    fresh.names.some((n, i) => n !== shown.names[i])
  );
}

export function leftLabel(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m} min ${s % 60} s` : `${s} s`;
}

type Child = Node | string | null | false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) e.setAttribute(k, v);
  for (const c of children) if (c !== null && c !== false) e.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return e;
}

export interface Deps {
  call: Call;
  channelId: string | null;
  now?: () => number;
  seal?: (input: SealInput) => Promise<{ enc: string; ct: string }>;
}

/** Renders the page into `root`; resolves once the first answer is shown. */
export async function mount(root: HTMLElement, deps: Deps): Promise<void> {
  const now = deps.now ?? Date.now;
  const seal = deps.seal ?? sealValues;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** One field per requested name, once the page shows them. */
  const inputs = new Map<string, HTMLInputElement>();
  /** Drops every value the page holds in its fields; `off` also turns the fields off (the flow is over). */
  const clear = (off = false) => {
    for (const input of inputs.values()) {
      input.value = '';
      if (off) input.disabled = true;
    }
  };

  const show = (...children: Child[]) => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    root.replaceChildren(el('main', { class: 'sp' }, ...children));
  };
  const notice = (msg: string) => show(el('p', { class: 'sp-notice', role: 'status' }, msg));
  const gone = () => show(el('p', { class: 'sp-notice', role: 'status' }, text.notAvailable), el('a', { class: 'sp-btn', href: '/' }, text.openBrain));
  const signIn = (id: string) =>
    show(el('p', { class: 'sp-notice' }, text.signIn), el('a', { class: 'sp-btn sp-primary', href: `/login?next=${encodeURIComponent(`/secrets/${id}`)}` }, text.signInLink));
  /** Errors that end the page: no session, or a channel the caller may not (or no longer) answer. */
  const fatal = (r: Extract<ApiResult<unknown>, { ok: false }>, id: string): boolean => {
    const auth = r.code === 'unauthenticated' || r.status === 401;
    if (!auth && r.code !== 'not_found') return false;
    clear(true);
    if (auth) signIn(id);
    else gone();
    return true;
  };

  const id = deps.channelId;
  if (id === null) return gone();
  const first = await deps.call<ChannelView>('secret_get', { channel_id: id });
  if (!first.ok) {
    if (!fatal(first, id)) gone();
    return;
  }
  const ch = first.result;
  if (ch.role !== 'sender') return gone();
  const expiresAt = Date.parse(ch.expires_at);
  const r = ch.receiver;

  const time = el('span', { class: 'sp-time' });
  /** Shows the time left every second; at expires_at, `expire` ends the page. */
  const countdown = (expire: () => void) => {
    const tick = () => {
      const left = expiresAt - now();
      if (left <= 0) return expire();
      time.textContent = text.timeLeft(leftLabel(left));
    };
    tick();
    timer = setInterval(tick, 1000);
  };

  const head = el(
    'section',
    { class: 'sp-to', 'aria-label': text.to },
    el('p', { class: 'sp-eyebrow' }, text.to),
    el('p', { class: 'sp-who' }, el('strong', { class: 'sp-name' }, r.name), ' ', r.external && el('span', { class: 'sp-badge' }, r.owner_label ? `${text.external} · ${r.owner_label}` : text.external)),
    el('p', { class: 'sp-meta' }, [r.display_name, text.kind[r.kind], r.manager ? text.managedBy(r.manager) : ''].filter((x) => x !== '').join(' · ')),
  );
  const names = el('section', { class: 'sp-req', 'aria-label': text.names }, el('p', { class: 'sp-eyebrow' }, text.names), el('ul', { class: 'sp-names' }, ...ch.names.map((n) => el('li', {}, el('code', {}, n)))));
  const status = el('p', { class: 'sp-meta' }, time, ' · ', text.state[ch.state]);

  if (ch.state !== 'open') {
    show(el('h1', {}, text.title), head, names, status);
    countdown(() => notice(text.expired));
    return;
  }

  const error = el('p', { class: 'sp-error', role: 'alert' });
  const info = el('p', { class: 'sp-meta', role: 'status' });
  const fields = el('div', { class: 'sp-fields' });
  for (const [i, n] of ch.names.entries()) {
    const input = el('input', {
      id: `sp-v${i}`,
      class: 'sp-input',
      type: 'password',
      autocomplete: 'off',
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
      'data-1p-ignore': '',
      'data-lpignore': 'true',
      'data-bwignore': '',
      'data-form-type': 'other',
    });
    input.addEventListener('paste', (ev) => onPaste(ev));
    inputs.set(n, input);
    fields.append(el('div', { class: 'sp-field' }, el('label', { for: input.id }, el('code', {}, n)), input));
  }
  const sendBtn = el('button', { type: 'button', class: 'sp-btn sp-primary' }, buttonLabel(ch.names.length, r));
  const declineBtn = el('button', { type: 'button', class: 'sp-btn' }, text.decline);

  /** Set once the request is known to have changed or this browser can't seal: Send stays off until a reload. */
  let locked = false;
  /** Set once the request can't be answered any more (expired, already answered): Decline is off too. */
  let over = false;
  const busy = (on: boolean) => {
    sendBtn.disabled = on;
    declineBtn.disabled = on;
  };
  const fail = (msg: string) => {
    info.textContent = '';
    error.textContent = msg;
  };
  /** Ends the flow while the page stays: every value dropped, the fields and Send off; `final` turns Decline off too. */
  const stop = (msg: string, final: boolean) => {
    clear(true);
    locked = true;
    over ||= final;
    sendBtn.disabled = true;
    declineBtn.disabled = over;
    fail(msg);
  };
  const expire = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    time.textContent = '';
    stop(text.expired, true);
  };
  // Leaving the page drops the values, so a page restored from the back/forward cache never shows them.
  window.addEventListener('pagehide', () => clear());
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted) clear();
  });

  function onPaste(ev: ClipboardEvent): void {
    const pasted = ev.clipboardData?.getData('text/plain') ?? '';
    if (!looksLikeEnv(pasted)) {
      // An input drops line breaks silently: refuse instead of sending a different value.
      if (/[\r\n]/.test(pasted)) {
        ev.preventDefault();
        fail(text.multiLine);
      }
      return;
    }
    ev.preventDefault();
    const parsed = parseEnv(pasted);
    if (!parsed.ok) return fail(text.envProblem(parsed.line, parsed.reason));
    const keys = [...parsed.values.keys()];
    const stray = keys.findIndex((k) => !inputs.has(k));
    if (stray !== -1) {
      parsed.values.clear();
      return fail(text.envUnrequested(stray + 1));
    }
    for (const [k, v] of parsed.values) inputs.get(k)!.value = v;
    parsed.values.clear();
    error.textContent = '';
    info.textContent = text.filled(keys.length);
  }

  sendBtn.addEventListener('click', () => void onSend());
  declineBtn.addEventListener('click', () => void onDecline());

  async function onSend(): Promise<void> {
    error.textContent = '';
    const values = new Map<string, string>();
    for (const [n, input] of inputs) {
      const p = valueProblem(input.value);
      if (p) return fail(text.valueProblem(n, p));
      values.set(n, input.value);
    }
    busy(true);
    try {
      // The request alone never authorizes a release: compare with fresh metadata before sealing anything.
      const fresh = await deps.call<ChannelView>('secret_get', { channel_id: ch.channel_id });
      if (!fresh.ok) {
        if (!fatal(fresh, ch.channel_id)) fail(text.failed);
        return;
      }
      if (over) return;
      if (changed(ch, fresh.result)) return stop(text.changed, false);
      let box: { enc: string; ct: string };
      try {
        box = await seal({ channelId: ch.channel_id, receiver: r.name, names: ch.names, pubkey: ch.pubkey, values });
      } catch {
        return stop(text.cannotSeal, false);
      }
      // The request expired while sealing: send nothing.
      if (over) return;
      const res = await deps.call<{ state: 'accepted' }>('secret_send', { channel_id: ch.channel_id, receiver: r.name, names: ch.names, enc: box.enc, ct: box.ct });
      if (res.ok) {
        clear(true);
        // Accepted by Brain is not installed: only the receiver knows whether it installed the values.
        show(el('h1', {}, text.sent), el('p', { class: 'sp-meta' }, text.sentTo(ch.names.length, r)), el('p', { class: 'sp-meta' }, text.notInstalled));
        return;
      }
      if (fatal(res, ch.channel_id)) return;
      if (res.code === 'conflict') {
        clear(true);
        notice(text.alreadyAnswered);
        return;
      }
      if (res.code === 'invalid_input') return stop(text.changed, false);
      fail(text.failed);
    } finally {
      values.clear();
      declineBtn.disabled = over;
      sendBtn.disabled = locked;
    }
  }

  async function onDecline(): Promise<void> {
    error.textContent = '';
    busy(true);
    const res = await deps.call<{ state: 'closed' }>('secret_cancel', { channel_id: ch.channel_id });
    if (res.ok) {
      clear(true);
      show(el('h1', {}, text.declined));
      return;
    }
    if (fatal(res, ch.channel_id)) return;
    if (res.code === 'conflict') return stop(text.alreadyAnswered, true);
    busy(false);
    sendBtn.disabled = locked;
    fail(text.declineFailed);
  }

  show(
    el('h1', {}, text.title),
    head,
    names,
    status,
    el('p', { class: 'sp-note' }, text.encrypted(r.name)),
    el('p', { class: 'sp-note' }, text.clipboard),
    fields,
    el('p', { class: 'sp-meta' }, text.singleLine),
    el('p', { class: 'sp-meta' }, text.pasteHint),
    error,
    info,
    el('div', { class: 'sp-actions' }, sendBtn, declineBtn),
  );
  countdown(expire);
}
