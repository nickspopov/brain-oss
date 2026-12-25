// Plain text of a markdown preview (a message snippet, a search snippet, a conversation's last line): previews are one
// line of text, so inline markdown is taken out rather than rendered — `Brain **v0.5.0** is [live](https://…)` reads
// “Brain v0.5.0 is live”. Only markup is removed; the words stay, code spans keep their text verbatim, and a
// backslash escape keeps its character. Not a markdown parser: a malformed or cut-off marker may stay as text.

/** Private-use stand-ins for escaped characters while the markers are removed. */
const ESC_BASE = 0xe000;
/** Stand-ins for the start and end of a highlighted range (plainSnippet). */
const MARK_ON = '\ue100';
const MARK_OFF = '\ue101';
const ESCAPABLE = '\\`*_{}[]()#+-.!~>|<';

function inline(s: string): string {
  return (
    s
      // Images keep their alt text, links their text; a reference link loses its label.
      .replace(/!\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      // Autolinks: <https://…> → https://…
      .replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1')
      // Strong, strike, emphasis (underscores only at word edges, so snake_case stays).
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
      .replace(/\*(?=\S)([^*]*?\S)\*/g, '$1')
      .replace(/(^|[^\p{L}\p{N}_\ue100\ue101])(\ue100?)_(?=\S)([^_]*?\S)_(?!\ue100?[\p{L}\p{N}_])/gu, '$1$2$3')
      // A marker left without its partner (a snippet cut in the middle of **bold**).
      .replace(/\*\*|~~/g, '')
  );
}

/** One line of plain text from a markdown preview: inline markup removed, block markers dropped, whitespace folded. */
export function plainText(md: string | null | undefined): string {
  if (!md) return '';
  // Escapes first, so an escaped marker is never read as markup.
  let s = md.replace(/\\(.)/g, (m, ch: string) => {
    const i = ESCAPABLE.indexOf(ch);
    return i < 0 ? m : String.fromCharCode(ESC_BASE + i);
  });
  // Block markers at the start of a line: headings, quotes, list items, rules.
  s = s.replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/gm, '').replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '');
  // Code spans keep their text exactly; markup is removed only outside them.
  let out = '';
  const code = /(`+)([\s\S]*?[^`])\1(?!`)/g;
  let at = 0;
  for (let m = code.exec(s); m !== null; m = code.exec(s)) {
    out += inline(s.slice(at, m.index)) + m[2]!.trim();
    at = m.index + m[0].length;
  }
  out += inline(s.slice(at));
  out = out.replace(/[\ue000-\ue0ff]/g, (c) => ESCAPABLE[c.charCodeAt(0) - ESC_BASE] ?? c);
  return out.replace(/\s+/g, ' ').trim();
}

/** Block markup inside a snippet that the server already folded into one line: fences, table rules and pipes, headings, task boxes. */
function unfold(s: string): string {
  let out = s
    .replace(/(^|\s)(?:`{3,}|~{3,})[\w+\-\ue100\ue101]*(?=\s|$)/g, '$1')
    .replace(/(^|\s)[\ue100]?#{1,6}(?=\s+\S)/g, '$1')
    .replace(/(^|\s)[-*+] \[[ xX]\](?=\s)/g, '$1');
  // A table: a rule row, two rows meeting, or a cut-off edge; a lone pipe in prose or a command stays.
  if (/\|\s*:?-{2,}|\|\s*\||^\s*\||\|\s*$/.test(out)) {
    out = out
      .replace(/(?:\|\s*:?-{2,}:?\s*)+\|?/g, '|')
      .replace(/\s*\|[\s|]*/g, ' · ')
      .replace(/^\s*·\s*|\s*·\s*$/g, '');
  }
  return out;
}

/** A search snippet as readable text, with its highlights moved to the same words; the `title` it opens with is left out. */
export function plainSnippet(text: string, highlights: readonly (readonly [number, number])[] = [], title = ''): { text: string; highlights: [number, number][] } {
  let marked = '';
  let at = 0;
  for (const [a, b] of [...highlights].sort((x, y) => x[0] - y[0])) {
    if (a < at || b <= a || b > text.length) continue;
    marked += text.slice(at, a) + MARK_ON + text.slice(a, b) + MARK_OFF;
    at = b;
  }
  const plain = plainText(unfold(marked + text.slice(at)));
  let out = '';
  let start = -1;
  const moved: [number, number][] = [];
  for (const ch of plain) {
    if (ch === MARK_ON) start = out.length;
    else if (ch === MARK_OFF) {
      if (start >= 0 && out.length > start) moved.push([start, out.length]);
      start = -1;
    } else out += ch;
  }
  const cut = title !== '' && out.startsWith(`${title} `) ? title.length + 1 : 0;
  return { text: out.slice(cut), highlights: moved.filter(([a]) => a >= cut).map(([a, b]) => [a - cut, b - cut]) };
}
