// Markdown preview: markdown-it with `html: false`, then DOMPurify.
// External images are not loaded (CSP `img-src 'self' data:`; here they are replaced with a link),
// external links (after DOMPurify) open in a new tab without a referrer, relative ones lead to documents
// of the same space inside the UI.
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import { resolveDocLink, routes } from './routes';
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

interface RenderState {
  headings?: Heading[];
  slugs?: Map<string, number>;
}

const md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: false });

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, rawEnv, self) => {
  const env = rawEnv as RenderEnv | undefined;
  const token = tokens[idx]!;
  const href = String(token.attrGet('href') ?? '');
  const local = env?.space ? resolveDocLink(env.docPath, href) : null;
  if (env && local) {
    token.attrSet('href', routes.doc(env.space, local.path) + local.hash);
    token.attrSet('data-internal', '1');
  }
  return defaultLinkOpen(tokens, idx, options, rawEnv, self);
};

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
  // The image is not loaded; a caption takes its place (and a link, if the address is external).
  const label = tx.markdown.image(alt ? escapeHtml(alt) : '');
  if (/^https?:\/\//i.test(src)) {
    return `<a href="${escapeHtml(src)}" class="md-image-link">${label}</a>`;
  }
  return `<span class="md-image-link">${label}</span>`;
};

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

const PURIFY = {
  ADD_ATTR: ['data-internal', 'data-scroll'],
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed', 'svg', 'math'],
  FORBID_ATTR: ['style'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|\/|#|data:image\/(?:png|gif|jpeg|webp);)/i,
};

/** Safe preview HTML. */
export function renderMarkdown(src: string, env: RenderEnv): string {
  const html = md.render(src, { ...env });
  return DOMPurify.sanitize(html, PURIFY) as unknown as string;
}

/** Safe HTML of a document with ids on its headings, and the headings in order (Read's outline). */
export function renderDocument(src: string, env: RenderEnv): { html: string; headings: Heading[] } {
  const state: RenderState & RenderEnv = { ...env, headings: [], slugs: new Map() };
  const html = DOMPurify.sanitize(md.render(src, state as unknown as Record<string, unknown>), PURIFY) as unknown as string;
  return { html, headings: state.headings ?? [] };
}
