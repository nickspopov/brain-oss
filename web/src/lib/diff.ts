// A unified diff as a person reads it: the changed lines with their context, and how many unchanged lines lie between
// them. No file headers, no hunk headers. Text only: document content never becomes HTML.

export interface DiffLine {
  op: 'ctx' | 'add' | 'del';
  text: string;
  /** The last line of its text, without a line break after it. */
  noEol?: true;
}
export type DiffPart = DiffLine | { op: 'gap'; lines: number };

export interface ParsedDiff {
  parts: DiffPart[];
  /** Added and removed lines together. */
  changed: number;
  /** There was no text before / there is none after. */
  created: boolean;
  emptied: boolean;
  /** Every change is inside the frontmatter at the top. */
  frontmatterOnly: boolean;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const OP: Record<string, DiffLine['op']> = { ' ': 'ctx', '+': 'add', '-': 'del' };

export function parseDiff(diff: string): ParsedDiff {
  const out: ParsedDiff = { parts: [], changed: 0, created: false, emptied: false, frontmatterOnly: false };
  let oldLeft = 0;
  let newLeft = 0;
  /** The next line of the new text not shown yet. */
  let next = 1;
  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const last = out.parts[out.parts.length - 1];
      if (line.startsWith('\\')) {
        if (last && last.op !== 'gap') last.noEol = true;
        continue;
      }
      const op = OP[line[0] ?? ' '];
      if (!op) continue;
      if (op !== 'add') oldLeft--;
      if (op !== 'del') newLeft--;
      if (op !== 'ctx') out.changed++;
      out.parts.push({ op, text: line.slice(1) });
      continue;
    }
    const last = out.parts[out.parts.length - 1];
    if (line.startsWith('\\') && last && last.op !== 'gap') last.noEol = true;
    const m = HUNK.exec(line);
    if (!m) continue;
    oldLeft = Number(m[2] ?? 1);
    newLeft = Number(m[4] ?? 1);
    // A hunk without new lines names the line before it.
    const start = Number(m[3]) + (newLeft === 0 ? 1 : 0);
    out.created ||= Number(m[1]) === 0 && oldLeft === 0;
    out.emptied ||= Number(m[3]) === 0 && newLeft === 0;
    if (start > next) out.parts.push({ op: 'gap', lines: start - next });
    next = start + newLeft;
  }
  out.frontmatterOnly = !out.created && !out.emptied && onlyFrontmatter(out.parts);
  return out;
}

function onlyFrontmatter(parts: DiffPart[]): boolean {
  const [first, ...rest] = parts;
  if (!first || first.op === 'gap' || first.text.trimEnd() !== '---') return false;
  let open = true;
  let changed = first.op !== 'ctx';
  for (const p of rest) {
    // A folded stretch may hide the end of the frontmatter.
    if (p.op === 'gap') return false;
    if (p.op !== 'ctx') {
      if (!open) return false;
      changed = true;
    }
    if (open && p.text.trimEnd() === '---') open = false;
  }
  return changed;
}
