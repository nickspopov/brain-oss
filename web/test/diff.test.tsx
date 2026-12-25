// The one readable diff (lib/diff.ts, ui/InlineDiff.tsx DiffView): the proposal page, History, a proposal over its
// document and a save conflict all show it.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createTwoFilesPatch } from 'diff';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDiff } from '../src/lib/diff';
import { diffTexts } from '../src/lib/edit';
import { DIFF_SHOWN_MAX, DiffView } from '../src/ui/InlineDiff';

const patch = (a: string, b: string) => createTwoFilesPatch('a/x.md', 'b/x.md', a, b, 'rev 1', 'rev 2', { context: 3 });
const lines = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from}\n`).join('');
const rows = () => [...screen.getByRole('group').children].map((d) => `${d.className}|${d.textContent}`);

afterEach(() => cleanup());

describe('parseDiff', () => {
  it('folds unchanged stretches into their exact length, before and between the changes', () => {
    const text = lines(60);
    const d = parseDiff(patch(text, text.replace('line 10\n', 'line ten\n').replace('line 54\n', '')));
    expect(d.parts.filter((p) => p.op !== 'ctx')).toEqual([
      { op: 'gap', lines: 6 },
      { op: 'del', text: 'line 10' },
      { op: 'add', text: 'line ten' },
      { op: 'gap', lines: 37 },
      { op: 'del', text: 'line 54' },
    ]);
    expect(d).toMatchObject({ changed: 3, created: false, emptied: false, frontmatterOnly: false });
  });

  it('changed lines that look like diff headers are changes', () => {
    const d = parseDiff(patch('-- old\nkeep\n', '++ new\nkeep\n@@ -1 +1 @@\n'));
    expect(d.parts).toEqual([
      { op: 'del', text: '-- old' },
      { op: 'add', text: '++ new' },
      { op: 'ctx', text: 'keep' },
      { op: 'add', text: '@@ -1 +1 @@' },
    ]);
  });

  it('knows a new text, a removed one, a missing last line break and equal texts', () => {
    expect(parseDiff(patch('', 'a\nb\n'))).toMatchObject({ changed: 2, created: true, emptied: false, parts: [{ op: 'add', text: 'a' }, { op: 'add', text: 'b' }] });
    expect(parseDiff(patch('a\n', ''))).toMatchObject({ changed: 1, created: false, emptied: true });
    expect(parseDiff(patch('a\n', 'a')).parts).toEqual([{ op: 'del', text: 'a' }, { op: 'add', text: 'a', noEol: true }]);
    expect(parseDiff(patch('a\n', 'a\n')).changed).toBe(0);
    expect(parseDiff('').changed).toBe(0);
  });

  it('frontmatter-only: every change is above its closing line; a change below, or a place it cannot see, is not', () => {
    const doc = (tags: string, body = 'Text.\n') => `---\ntags: [${tags}]\n---\n# T\n\n${body}`;
    const only = (a: string, b: string) => parseDiff(patch(a, b)).frontmatterOnly;
    expect(only(doc('a'), doc('b'))).toBe(true);
    expect(only('# T\n', '---\ntags: [a]\n---\n# T\n')).toBe(true);
    expect(only(doc('a'), doc('b', 'Other.\n'))).toBe(false);
    expect(only(doc('a'), doc('a', 'Other.\n'))).toBe(false);
    expect(only('# T\n\na\n', '# T\n\nb\n')).toBe(false);
    const long = (v: string) => `---\n${lines(20)}key: ${v}\n---\n# T\n`;
    expect(only(long('a'), long('b'))).toBe(false);
  });
});

describe('DiffView', () => {
  it('shows no raw headers, the fold as "… 40 lines", and content as text', () => {
    const body = lines(44);
    render(<DiffView diff={patch(`a\n${body}b\n`, `<b onclick=x>\n${body}c\n`)} label="Changes" />);
    expect(rows()).toEqual([
      'del|−a',
      'add|+<b onclick=x>',
      ...[1, 2, 3].map((n) => `ctx|line ${n}`),
      'gap|… 38 lines',
      ...[42, 43, 44].map((n) => `ctx|line ${n}`),
      'del|−b',
      'add|+c',
    ]);
    expect(screen.getByRole('group', { name: 'Changes' }).textContent).not.toMatch(/@@|x\.md|rev 1/);
  });

  it('says what a new, an emptied and a frontmatter-only text is; equal texts have a sentence of their own', () => {
    const { rerender } = render(<DiffView diff={patch('', 'a\n')} label="d" />);
    expect(screen.getByText('There was no text before: everything below is new.')).toBeTruthy();
    rerender(<DiffView diff={patch('a\n', '')} label="d" />);
    expect(screen.getByText('All text was removed.')).toBeTruthy();
    rerender(<DiffView diff={patch('---\na: 1\n---\nT\n', '---\na: 2\n---\nT\n')} label="d" />);
    expect(screen.getByText(/^Only the properties at the top/)).toBeTruthy();
    rerender(<DiffView diff={diffTexts('a', 'same\n', 'b', 'same\n')} label="d" />);
    expect(screen.getByText('No differences.')).toBeTruthy();
    rerender(<DiffView diff="" label="d" same="Moved only." />);
    expect(screen.getByText('Moved only.')).toBeTruthy();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('a very long diff starts with its first lines; the rest is one click away', () => {
    render(<DiffView diff={patch('', lines(DIFF_SHOWN_MAX + 50))} label="d" />);
    expect(rows()).toHaveLength(DIFF_SHOWN_MAX);
    fireEvent.click(screen.getByRole('button', { name: `Show all ${DIFF_SHOWN_MAX + 50} lines` }));
    expect(rows()).toHaveLength(DIFF_SHOWN_MAX + 50);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
