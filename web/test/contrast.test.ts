// Contrast test (spec §10.4): parses web/src/styles/tokens.css, resolves each light-dark(a, b) into the two themes,
// composites rgba fills over each surface and asserts WCAG 2.x contrast. --text-disabled is exempt (WCAG 1.4.3 excludes
// inactive controls) and never carries information.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SYNTAX } from '../src/components/CodeEditor';

type Rgba = [number, number, number, number];
type Theme = 'light' | 'dark';

const TOKENS = fs.readFileSync(path.resolve(import.meta.dirname, '../src/styles/tokens.css'), 'utf8');

/** The declarations of the first `:root{…}` block (the theme-independent token block). */
export function rootDecls(css: string): Map<string, string> {
  const start = css.indexOf(':root{');
  if (start === -1) throw new Error('no :root{ block');
  let depth = 0;
  let end = start;
  for (let i = css.indexOf('{', start); i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) {
      end = i;
      break;
    }
  }
  const body = css.slice(css.indexOf('{', start) + 1, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = new Map<string, string>();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1]!, m[2]!.trim());
  return out;
}

/** Splits `light-dark(a, b)` at the top-level comma. */
function lightDark(v: string): [string, string] | null {
  const m = /^light-dark\((.*)\)$/.exec(v.trim());
  if (!m) return null;
  let depth = 0;
  const s = m[1]!;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (s[i] === ',' && depth === 0) return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
  }
  throw new Error(`bad light-dark: ${v}`);
}

function parseColour(v: string): Rgba {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join('') : hex[1]!;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])];
  throw new Error(`not a colour: ${v}`);
}

export function colour(decls: Map<string, string>, name: string, theme: Theme): Rgba {
  let v = decls.get(name);
  if (v === undefined) throw new Error(`no token ${name}`);
  const ld = lightDark(v);
  if (ld) v = theme === 'light' ? ld[0] : ld[1];
  const ref = /^var\((--[\w-]+)\)$/.exec(v);
  return ref ? colour(decls, ref[1]!, theme) : parseColour(v);
}

/** `top` composited over an opaque `bottom`. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1];
}

function luminance([r, g, b]: Rgba): number {
  const ch = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

export function contrast(a: Rgba, b: Rgba): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const SURFACES = ['--bg-canvas', '--bg-chrome', '--bg-raised', '--bg-sunken', '--bg-overlay'];
const TEXTS = ['--text', '--text-2', '--text-3', '--accent', '--ok', '--warn', '--err'];
const STATUS: [string, string][] = [['--ok', '--fill-ok'], ['--warn', '--fill-warn'], ['--err', '--fill-err']];
const THEMES: Theme[] = ['light', 'dark'];

/** Every pair the spec names, with its minimum; returns the failures as readable lines. */
export function failures(decls: Map<string, string>): string[] {
  const out: string[] = [];
  const check = (what: string, fg: Rgba, bg: Rgba, min: number) => {
    const c = contrast(over(fg, bg), bg);
    if (c < min) out.push(`${what}: ${c.toFixed(2)} < ${min}`);
  };
  for (const t of THEMES) {
    const c = (n: string) => colour(decls, n, t);
    for (const s of SURFACES) {
      const surface = c(s);
      for (const fg of TEXTS) check(`${t} ${fg} on ${s}`, c(fg), surface, 4.5);
      for (const [fg, fill] of STATUS) check(`${t} ${fg} on ${fill} over ${s}`, c(fg), over(c(fill), surface), 4.5);
      check(`${t} --text-2 on --fill-active over ${s}`, c('--text-2'), over(c('--fill-active'), surface), 4.5);
      check(`${t} --accent (focus ring) on ${s}`, c('--accent'), surface, 3.0);
      check(`${t} --line-field (input border) on ${s}`, c('--line-field'), surface, 3.0);
    }
    check(`${t} --on-accent on --accent-solid`, c('--on-accent'), c('--accent-solid'), 4.5);
    for (let i = 1; i <= 8; i++) check(`${t} --on-hue on --hue-${i}`, c('--on-hue'), c(`--hue-${i}`), 4.5);
  }
  return out;
}

describe('design tokens: contrast (WCAG 2.x)', () => {
  const decls = rootDecls(TOKENS);

  it('reads every token the check needs, in both themes', () => {
    const names = [...SURFACES, ...TEXTS, '--fill-ok', '--fill-warn', '--fill-err', '--fill-active', '--on-accent', '--accent-solid', '--on-hue', '--line-field'];
    for (let i = 1; i <= 8; i++) names.push(`--hue-${i}`);
    for (const n of names) for (const t of THEMES) expect(colour(decls, n, t)).toHaveLength(4);
    // light-dark really differs between the themes
    expect(colour(decls, '--bg-canvas', 'light')).not.toEqual(colour(decls, '--bg-canvas', 'dark'));
  });

  it('every text, status, accent, avatar and fill pair passes (4.5; 3.0 for the focus ring and the input border)', () => {
    expect(failures(decls)).toEqual([]);
  });

  it('inputs wear that border: every field class uses --shadow-field, and a card’s hairline would not do', () => {
    for (const [file, rule] of [['ui/ui.css', '.field'], ['ui/ui.css', '.inp'], ['ui/ui.css', '.selbox select'], ['pages/manage/manage.css', '.adm-inp'], ['pages/people/people.css', '.sheet textarea']] as const) {
      const css = fs.readFileSync(path.resolve(import.meta.dirname, '../src', file), 'utf8');
      expect(css.split('\n').find((l) => l.startsWith(`${rule}{`)), rule).toContain('box-shadow:var(--shadow-field)');
    }
    expect(decls.get('--shadow-field')).toBe('0 0 0 1px var(--line-field)');
    const hairline = new Map(decls).set('--line-field', decls.get('--line')!);
    expect(failures(hairline).filter((l) => l.includes('--line-field'))).toHaveLength(SURFACES.length * THEMES.length);
  });

  it('each callout has a colour of its own from the checked text tokens, an icon, and no other colour on its text', () => {
    const css = fs.readFileSync(path.resolve(import.meta.dirname, '../src/ui/ui.css'), 'utf8');
    const rules = [...css.matchAll(/^\.callout-(note|tip|important|warning|caution)\{--co:var\((--[\w-]+)\);--co-icon:url\("data:image\/svg\+xml,/gm)];
    expect(rules.map((m) => m[1])).toEqual(['note', 'tip', 'important', 'warning', 'caution']);
    expect(new Set(rules.map((m) => m[2])).size).toBe(5);
    for (const [, type, token] of rules) expect(TEXTS, type).toContain(token);
    expect(css).toContain(':is(.prose,.md) .callout{border-left-color:var(--co);color:var(--text)}');
    expect(css).toMatch(/^\.callout-title\{[^}]*color:var\(--co\)\}$/m);
  });

  it('editor syntax colours are tokens and readable on the text, the active line and the selection (4.5)', () => {
    const colours = SYNTAX.flatMap((s) => ('color' in s ? [s.color] : []));
    expect(colours.length).toBeGreaterThan(0);
    const low: string[] = [];
    for (const v of colours) {
      const name = /^var\((--[\w-]+)\)$/.exec(v!)![1]!;
      for (const t of THEMES) {
        const page = colour(decls, '--bg-raised', t);
        for (const bg of [page, ...['--fill-hover', '--fill-accent'].map((f) => over(colour(decls, f, t), page))]) {
          const c = contrast(colour(decls, name, t), bg);
          if (c < 4.5) low.push(`${t} ${name} on ${bg.map(Math.round).join(',')}: ${c.toFixed(2)}`);
        }
      }
    }
    expect(low).toEqual([]);
  });

  it('the checker is strict: the mock values before the §3.2 amendments fail exactly the three status-on-tint pairs', () => {
    const mock = new Map(decls);
    mock.set('--ok', 'light-dark(#1f7a3d,#62c58e)');
    mock.set('--warn', 'light-dark(#96600a,#e0aa58)');
    mock.set('--err', 'light-dark(#c4302b,#ff7d70)');
    const f = failures(mock);
    expect(f.length).toBeGreaterThan(0);
    expect(f.every((l) => /^light --(ok|warn|err) on --fill-(ok|warn|err) over /.test(l))).toBe(true);
    for (const s of ['--ok', '--warn', '--err']) expect(f.some((l) => l.startsWith(`light ${s} on`))).toBe(true);
    // and .av.off with the mock's --text-3 on --fill-active fails; the final rule uses --text-2
    const off = contrast(over(colour(decls, '--text-3', 'light'), over(colour(decls, '--fill-active', 'light'), colour(decls, '--bg-canvas', 'light'))), over(colour(decls, '--fill-active', 'light'), colour(decls, '--bg-canvas', 'light')));
    expect(off).toBeLessThan(4.5);
  });

  it('WCAG reference values', () => {
    expect(contrast([0, 0, 0, 1], [255, 255, 255, 1])).toBeCloseTo(21, 5);
    expect(contrast([118, 118, 118, 1], [255, 255, 255, 1])).toBeCloseTo(4.54, 2);
  });
});
