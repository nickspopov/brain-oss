// Markdown preview: markdown-it with `html: false`, then DOMPurify.
// External images are not loaded (CSP `img-src 'self' data:`; here they are replaced with a link),
// external links (after DOMPurify) open in a new tab without a referrer, relative ones lead to documents
// of the same space inside the UI.
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import { fileUrl } from '../api/client';
import { resolveDocLink, resolveLink, routes } from './routes';
import { tx } from '../i18n';

export interface RenderEnv {
  [key: string]: unknown;
  space: string;
  /** Path of the current document: relative links are resolved from it. */
  docPath: string;
}

/** A heading of a rendered document (the outline rail, spec §4 DocRail). */
export interface Heading {
  id: string;
  level: number;
  text: string;
}

/**
 * A GFM task-list item (`- [ ] text`, `* [x]`, `1. [X]`): `offset` is the index in the rendered source of the
 * character between the brackets (space or x), so a toggle flips exactly that item, even among items with the same text.
 */
export interface TaskItem {
  offset: number;
  checked: boolean;
  /** The item's first line as written (markdown), for the revision message. */
  source: string;
}

interface RenderState {
  headings?: Heading[];
  slugs?: Map<string, number>;
  tasks?: TaskItem[];
  /** File embeds rendered so far (images and videos from the space). */
  embeds?: number;
}

/** At most this many file embeds are loaded per document; the rest become links (each one is a request). */
export const MAX_EMBEDS = 20;
const VIDEO_RE = /\.(?:mp4|webm)$/i;

const md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: false });

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Addresses that stay links as written; every other one in a space becomes its address in Brain, or no link. */
const LINK_HREF = /^(?:https?:|mailto:|\/\/|\/$|#)/i;
const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, rawEnv, self) => {
  const env = rawEnv as RenderEnv | undefined;
  const token = tokens[idx]!;
  const href = String(token.attrGet('href') ?? '');
  const local = env?.space ? resolveLink(env.docPath, href) : null;
  if (env && local) {
    const space = local.space ?? env.space;
    token.attrSet('href', local.path ? routes.doc(space, local.path) + local.hash : routes.space(space));
    token.attrSet('data-internal', '1');
  } else if (!LINK_HREF.test(href) && (env?.space || !href.startsWith('/'))) {
    // No address in Brain and none the sanitiser keeps: its text alone, not a link that does nothing. Links never nest,
    // so the next link_close is this one's.
    const close = tokens.slice(idx).find((t) => t.type === 'link_close');
    if (close) close.meta = { dropped: true };
    return '';
  }
  return defaultLinkOpen(tokens, idx, options, rawEnv, self);
};
md.renderer.rules.link_close = (tokens, idx) => ((tokens[idx]!.meta as { dropped?: boolean } | null)?.dropped ? '' : '</a>');

/** A heading id from its text: lower case, letters and digits of any script, dashes; `h-` keeps it off DOM names. */
function slugOf(text: string): string {
  const s = text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `h-${s || 'section'}`;
}

md.renderer.rules.heading_open = (tokens, idx, options, rawEnv, self) => {
  const env = rawEnv as RenderState | undefined;
  const token = tokens[idx]!;
  const text = tokens[idx + 1]?.children?.map((c) => (c.type === 'text' || c.type === 'code_inline' ? c.content : '')).join('') ?? '';
  if (env?.slugs) {
    const base = slugOf(text);
    const n = env.slugs.get(base) ?? 0;
    env.slugs.set(base, n + 1);
    const id = n === 0 ? base : `${base}-${n + 1}`;
    token.attrSet('id', id);
    env.headings?.push({ id, level: Number(token.tag.slice(1)), text });
  }
  return self.renderToken(tokens, idx, options);
};

// Task lists (GFM): a list item whose first paragraph opens with `[ ]`, `[x]` or `[X]` and a space (or nothing). The
// marker becomes a checkbox, disabled in the HTML; components/Markdown enables it where the reader may toggle it. The
// item's source offset comes from its paragraph's first line: after any blockquote and list markers on that line, the
// first character must be the `[` of the marker, or the item is left as text.
const TASK_RE = /^\[([ xX])\](?=[ \t]|$)/;
const TASK_LINE_RE = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*\[[ xX]\]/;

md.core.ruler.push('task_lists', (state) => {
  const env = state.env as RenderState | undefined;
  const tokens = state.tokens;
  let lineStarts: number[] | null = null;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i]!;
    if (inline.type !== 'inline' || tokens[i - 1]!.type !== 'paragraph_open' || tokens[i - 2]!.type !== 'list_item_open') continue;
    const m = TASK_RE.exec(inline.content);
    const first = inline.children?.[0];
    if (!m || !inline.map || first?.type !== 'text' || !first.content.startsWith(m[0])) continue;
    // Source position of the marker on the paragraph's first line.
    if (!lineStarts) {
      lineStarts = [0];
      for (let at = state.src.indexOf('\n'); at !== -1; at = state.src.indexOf('\n', at + 1)) lineStarts.push(at + 1);
    }
    const lineStart = lineStarts[inline.map[0]];
    if (lineStart === undefined) continue;
    const end = state.src.indexOf('\n', lineStart);
    const line = state.src.slice(lineStart, end === -1 ? undefined : end);
    const lm = TASK_LINE_RE.exec(line);
    if (!lm) continue;
    const offset = lineStart + lm[0].length - 2;
    const checked = m[1] !== ' ';
    first.content = first.content.slice(m[0].length).replace(/^[ \t]/, '');
    const label = (inline.children ?? []).map((c) => (c.type === 'text' || c.type === 'code_inline' ? c.content : '')).join('').trim();
    const box = new state.Token('task_checkbox', 'input', 0);
    const tasks = env?.tasks;
    box.meta = { index: tasks?.length ?? 0, checked, label };
    inline.children!.unshift(box);
    tasks?.push({ offset, checked, source: line.slice(lm[0].length + 1).trim() });
    tokens[i - 2]!.attrJoin('class', 'task-list-item');
    // The list that holds it: the nearest open list before the item.
    for (let j = i - 3, depth = 0; j >= 0; j--) {
      const t = tokens[j]!;
      if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') depth++;
      else if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
        if (depth === 0) {
          if (!String(t.attrGet('class') ?? '').includes('contains-task-list')) t.attrJoin('class', 'contains-task-list');
          break;
        }
        depth--;
      }
    }
  }
});

md.renderer.rules.task_checkbox = (tokens, idx) => {
  const { index, checked, label } = tokens[idx]!.meta as { index: number; checked: boolean; label: string };
  return `<input type="checkbox" class="task-check" data-task="${index}"${checked ? ' checked' : ''} disabled aria-label="${escapeHtml(label)}">`;
};

// `~text~` (GitHub's single tilde), only at word borders, like `_`: `a~b~c` and `~5` stay text, and so does a tilde
// beside a slash on its opening side (`~/notes`, `/~alex`). Its delimiters carry a marker of their own, so `~` never
// pairs with `~~`; markdown-it's balance_pairs does the pairing.
const TILDE = 0x7e;
const SINGLE_TILDE = -TILDE;
md.inline.ruler.before('strikethrough', 'single_strike', (state, silent) => {
  const at = state.pos;
  if (silent || state.src.charCodeAt(at) !== TILDE) return false;
  const run = state.scanDelims(at, false);
  if (run.length !== 1) return false;
  const open = run.can_open && state.src[at - 1] !== '/' && state.src[at + 1] !== '/';
  if (!open && !run.can_close) return false;
  state.push('text', '', 0).content = '~';
  state.delimiters.push({ marker: SINGLE_TILDE, length: 0, token: state.tokens.length - 1, end: -1, open, close: run.can_close });
  state.pos++;
  return true;
});
md.inline.ruler2.after('balance_pairs', 'single_strike', (state) => {
  for (const delimiters of [state.delimiters, ...state.tokens_meta.map((m) => m?.delimiters ?? [])]) {
    for (const d of delimiters) {
      if (d.marker !== SINGLE_TILDE || d.end === -1) continue;
      for (const [i, type, nesting] of [[d.token, 's_open', 1], [delimiters[d.end]!.token, 's_close', -1]] as const) {
        Object.assign(state.tokens[i]!, { type, tag: 's', nesting, markup: '~', content: '' });
      }
    }
  }
  return false;
});

// Callouts (GitHub): a quote whose first line is `[!NOTE]` (or another type below) alone. Class, icon (CSS) and title
// come from the type; an unknown type stays a plain quote. The marker's line is a block of its own, so what follows it
// is parsed like the start of any quote.
const CALLOUT_RE = /^\[!(note|tip|important|warning|caution)\][ \t]*$/i;
md.block.ruler.before('table', 'callout', (state, line) => {
  const quote = state.tokens.at(-1);
  if (quote?.type !== 'blockquote_open' || quote.map?.[0] !== line || state.sCount[line]! - state.blkIndent >= 4) return false;
  const m = CALLOUT_RE.exec(state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]));
  if (!m) return false;
  const type = m[1]!.toLowerCase() as keyof typeof tx.markdown.callout;
  quote.attrs = [['class', `callout callout-${type}`], ['role', 'note']];
  state.push('callout_title', 'p', 0).content = tx.markdown.callout[type];
  state.line = line + 1;
  return true;
});
md.renderer.rules.callout_title = (tokens, idx) => `<p class="callout-title">${escapeHtml(tokens[idx]!.content)}</p>\n`;

// Column alignment as a class: markdown-it writes an inline style, which the sanitiser and the page's CSP drop.
md.renderer.rules.th_open = md.renderer.rules.td_open = (tokens, idx) => {
  const token = tokens[idx]!;
  const align = /^text-align:(center|right)$/.exec(String(token.attrGet('style') ?? ''))?.[1];
  return align ? `<${token.tag} class="col-${align}">` : `<${token.tag}>`;
};

// Tables and code scroll inside a frame (spec §5: `.scroller`, a declared scroller for the overflow probe); the
// fade on the cut edge and the phone caption are added by components/Markdown.
md.renderer.rules.table_open = () => '<div class="scroller wide"><div class="in" data-scroll="">\n<table>\n';
md.renderer.rules.table_close = () => '</table>\n</div></div>\n';
const defaultFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const lang = tokens[idx]!.info.trim().split(/\s+/)[0] ?? '';
  const bar = lang ? `<div class="codebar">${escapeHtml(lang)}</div>` : '';
  return `<div class="scroller code">${bar}<div class="in" data-scroll="">${defaultFence(tokens, idx, options, env, self)}</div></div>\n`;
};
const defaultCodeBlock = md.renderer.rules.code_block!;
md.renderer.rules.code_block = (tokens, idx, options, env, self) =>
  `<div class="scroller code"><div class="in" data-scroll="">${defaultCodeBlock(tokens, idx, options, env, self)}</div></div>\n`;

md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]!;
  const src = String(token.attrGet('src') ?? '');
  const alt = self.renderInlineAsText(token.children ?? [], options, env);
  if (/^data:image\/(png|gif|jpeg|webp);/i.test(src)) {
    return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
  }
  const label = tx.markdown.image(alt ? escapeHtml(alt) : '');
  // A file of the same space (relative, or `/` from the space root; no scheme): through `/api/v1/files/`, which
  // serves only what the reader may read, inline only when its bytes are safe to show.
  const state = env as (RenderEnv & RenderState) | undefined;
  const local = state?.space ? resolveDocLink(state.docPath, src) : null;
  const url = state && local ? fileUrl(state.space, local.path) : null;
  if (state && local && url) {
    state.embeds = (state.embeds ?? 0) + 1;
    if (state.embeds > MAX_EMBEDS) return `<a href="${escapeHtml(routes.doc(state.space, local.path))}" data-internal="1" class="md-image-link">${label}</a>`;
    if (VIDEO_RE.test(local.path)) return `<video controls preload="none" src="${escapeHtml(url)}">${escapeHtml(alt)}</video>`;
    return `<img loading="lazy" src="${escapeHtml(url)}" alt="${escapeHtml(alt)}">`;
  }
  // The image is not loaded; a caption takes its place (and a link, if the address is external).
  if (/^https?:\/\//i.test(src)) {
    return `<a href="${escapeHtml(src)}" class="md-image-link">${label}</a>`;
  }
  return `<span class="md-image-link">${label}</span>`;
};

// The only input that survives sanitising is a task checkbox from the renderer above (markdown-it runs with
// `html: false`, so the source cannot write one; this keeps it that way should that ever change).
DOMPurify.addHook('uponSanitizeElement', (node, data) => {
  if (data.tagName !== 'input') return;
  const el = node as Element;
  if (el.getAttribute('type') !== 'checkbox' || el.getAttribute('class') !== 'task-check' || !/^\d+$/.test(el.getAttribute('data-task') ?? '')) el.remove();
});
// `type="checkbox"` does not pass ALLOWED_URI_REGEXP (DOMPurify checks every attribute value outside its URI-safe list);
// it is set back on the checkboxes that survived, rather than marking `type` URI-safe on every element.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'INPUT') node.setAttribute('type', 'checkbox');
});

// DOMPurify strips target/rel; external links are marked after sanitising (the hook below).
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName !== 'A') return;
  const href = node.getAttribute('href') ?? '';
  if (/^(https?:)?\/\//i.test(href) || /^mailto:/i.test(href)) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer nofollow');
  } else {
    node.removeAttribute('target');
  }
});

// Media elements come only from the image rule above; anything else is dropped: `src` must be a `data:` image (img
// only) or a file of the space under `/api/v1/files/` (not `//host`, not another route), and a video keeps nothing
// but `src`, `controls` and `preload` (no autoplay, poster, loop).
const FILES_SRC = /^\/api\/v1\/files\/[^/]/;
const DATA_IMAGE = /^data:image\/(?:png|gif|jpeg|webp);/i;
const VIDEO_ATTRS = new Set(['src', 'controls', 'preload']);
DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  if ((node as Element).tagName === 'VIDEO' && !VIDEO_ATTRS.has(data.attrName)) data.keepAttr = false;
});
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName !== 'IMG' && node.tagName !== 'VIDEO') return;
  const src = node.getAttribute('src') ?? '';
  if (!(FILES_SRC.test(src) || (node.tagName === 'IMG' && DATA_IMAGE.test(src)))) node.remove();
});

const PURIFY = {
  ADD_ATTR: ['data-internal', 'data-scroll', 'data-task', 'loading', 'preload'],
  // Their values (`lazy`, `none`) are not addresses; without this the URI check drops them.
  ADD_URI_SAFE_ATTR: ['loading', 'preload'],
  FORBID_TAGS: ['style', 'form', 'button', 'iframe', 'object', 'embed', 'svg', 'math', 'audio', 'source', 'track', 'picture'],
  FORBID_ATTR: ['style'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|\/|#|data:image\/(?:png|gif|jpeg|webp);)/i,
};

/** Safe preview HTML. */
export function renderMarkdown(src: string, env: RenderEnv): string {
  const html = md.render(src, { ...env, tasks: [], embeds: 0 });
  return sanitize(html);
}

/** The sanitiser of both renderers (exported for its tests: markdown-it alone cannot produce hostile markup). */
export function sanitize(html: string): string {
  return DOMPurify.sanitize(html, PURIFY) as unknown as string;
}

/**
 * Safe HTML of a document with ids on its headings, the headings in order (Read's outline) and its task-list items
 * (`data-task` of each checkbox is its index here).
 */
export function renderDocument(src: string, env: RenderEnv): { html: string; headings: Heading[]; tasks: TaskItem[] } {
  const state: RenderState & RenderEnv = { ...env, headings: [], slugs: new Map(), tasks: [], embeds: 0 };
  const html = sanitize(md.render(src, state as unknown as Record<string, unknown>));
  return { html, headings: state.headings ?? [], tasks: state.tasks ?? [] };
}

/**
 * The source with one task item set to `checked`. Refuses (null) when `offset` is not the inside of a `[ ]`/`[x]`
 * marker: the text is not the one the item was found in.
 */
export function setTask(src: string, offset: number, checked: boolean): string | null {
  if (src[offset - 1] !== '[' || src[offset + 1] !== ']' || !/[ xX]/.test(src[offset] ?? '')) return null;
  return src.slice(0, offset) + (checked ? 'x' : ' ') + src.slice(offset + 1);
}
