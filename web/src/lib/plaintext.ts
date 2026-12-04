// Plain text of a markdown preview (a message snippet, a search snippet, a conversation's last line): previews are one
// line of text, so inline markdown is taken out rather than rendered — `Brain **v0.5.0** is [live](https://…)` reads
// “Brain v0.5.0 is live”. Only markup is removed; the words stay, code spans keep their text verbatim, and a
// backslash escape keeps its character. Not a markdown parser: a malformed or cut-off marker may stay as text.

/** Private-use stand-ins for escaped characters while the markers are removed. */
const ESC_BASE = 0xe000;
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
      .replace(/(^|[^\p{L}\p{N}_])_(?=\S)([^_]*?\S)_(?![\p{L}\p{N}_])/gu, '$1$2')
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
