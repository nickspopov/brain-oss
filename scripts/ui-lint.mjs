#!/usr/bin/env node
// ui-lint (spec §10.3): no colours and no lengths outside the design tokens. Scans web/src/**/*.{ts,tsx,css}
// except web/src/styles/tokens.css and fails on hex colours, rgb()/hsl()/color-mix() with literal colours, CSS colour
// keywords in style objects, Tailwind palette classes, arbitrary values holding a colour or a length, and any px
// literal other than 0px/1px (hairlines). Exceptions live in scripts/ui-lint.allow, one per line:
//   path:line reason      one line of one file
//   path:* reason         a whole file (only for screens that another work item replaces; see the file)
// No dependencies. Run from anywhere: `node scripts/ui-lint.mjs` (also part of `npm --prefix web run lint`).
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'web', 'src');
const SKIP = new Set(['web/src/styles/tokens.css']);
const ALLOW_FILE = path.join(ROOT, 'scripts', 'ui-lint.allow');

const NAMED = 'aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen';
const PALETTE = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white';
const STYLE_PROPS = 'color|background|backgroundColor|borderColor|border|borderTopColor|borderBottomColor|borderLeftColor|borderRightColor|outline|outlineColor|fill|stroke|boxShadow|textDecorationColor|caretColor|accentColor';

/** Each rule: name, regex (global), and an optional filter on the match. */
const RULES = [
  { name: 'hex colour', re: /(?<![&\w])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi },
  { name: 'literal rgb/hsl colour', re: /\b(?:rgba?|hsla?)\(\s*[\d.]/gi },
  { name: 'color-mix with a literal colour', re: new RegExp(`color-mix\\([^;\`'"]*?(?:#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?)\\(|\\b(?:${NAMED})\\b)`, 'gi') },
  { name: 'colour keyword in a style object', re: new RegExp(`\\b(?:${STYLE_PROPS})\\s*:\\s*['"\`][^'"\`]*\\b(?:${NAMED})\\b`, 'g'), ext: ['.ts', '.tsx'] },
  {
    name: 'Tailwind palette class',
    re: new RegExp(`(?<![\\w-])(?:[\\w-]+:)*-?(?:bg|text|border|ring|fill|stroke|outline|divide|from|via|to|shadow|decoration)(?:-[xytrblse])?-(?:${PALETTE})(?:-\\d+)?(?:/\\d+)?(?![\\w-])`, 'g'),
  },
  { name: 'arbitrary value with a colour or a length', re: /-\[[^\]\s]*(?:#|px|rem|rgb)[^\]\s]*\]/g },
  { name: 'px literal (only 0px/1px hairlines; use a token)', re: /(?<![\w.#-])(\d+(?:\.\d+)?)px\b/g, keep: (m) => !/^(?:0|1)$/.test(m[1]) },
];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|css)$/.test(e.name)) out.push(p);
  }
  return out;
}

function readAllow() {
  if (!fs.existsSync(ALLOW_FILE)) return [];
  return fs
    .readFileSync(ALLOW_FILE, 'utf8')
    .split('\n')
    .map((l, i) => ({ text: l.trim(), lineNo: i + 1 }))
    .filter((l) => l.text && !l.text.startsWith('#'))
    .map(({ text, lineNo }) => {
      const m = /^(\S+?):(\*|\d+)\s+(\S.*)$/.exec(text);
      if (!m) throw new Error(`scripts/ui-lint.allow:${lineNo}: expected "path:line reason" or "path:* reason"`);
      return { file: m[1], line: m[2] === '*' ? '*' : Number(m[2]), reason: m[3], used: false };
    });
}

export function lintText(rel, text) {
  const hits = [];
  const ext = path.extname(rel);
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      if (rule.ext && !rule.ext.includes(ext)) continue;
      rule.re.lastIndex = 0;
      for (const m of line.matchAll(rule.re)) {
        if (rule.keep && !rule.keep(m)) continue;
        hits.push({ file: rel, line: i + 1, rule: rule.name, text: m[0] });
      }
    }
  });
  return hits;
}

function main() {
  const allow = readAllow();
  const files = walk(SRC).map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => !SKIP.has(f)).sort();
  const failures = [];
  let allowed = 0;
  for (const rel of files) {
    for (const h of lintText(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'))) {
      const a = allow.find((x) => x.file === h.file && (x.line === '*' || x.line === h.line));
      if (a) {
        a.used = true;
        allowed++;
      } else failures.push(h);
    }
  }
  for (const a of allow.filter((x) => !x.used)) console.warn(`ui-lint: stale exception (nothing to allow): ${a.file}:${a.line} — remove it from scripts/ui-lint.allow`);
  if (failures.length) {
    for (const f of failures) console.error(`${f.file}:${f.line}: ${f.rule}: ${f.text}`);
    console.error(`ui-lint: ${failures.length} problem(s) in ${new Set(failures.map((f) => f.file)).size} file(s). Use a token from web/src/styles/tokens.css.`);
    process.exit(1);
  }
  console.log(`ui-lint: ${files.length} files clean (${allowed} allowed by scripts/ui-lint.allow).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
