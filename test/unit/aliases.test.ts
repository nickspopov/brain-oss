// Input aliases (OpDef.aliases): the alias call becomes the canonical call before validation.
import { describe, expect, it } from 'vitest';
import { canonicalInput, documentAddress, folderAddress, renamed, singleEdit } from '../../src/ops/aliases.js';
import { OpError } from '../../src/ops/errors.js';

const ID = '01JZZZZZZZZZZZZZZZZZZZZZZZ';

function problem(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof OpError) return `${e.code}: ${e.message}`;
    throw e;
  }
  throw new Error('expected an error');
}

describe('renamed', () => {
  const spaces = renamed('space', 'spaces', (v) => (typeof v === 'string' ? [v] : v));

  it('moves and converts the value; other fields stay', () => {
    expect(renamed('prefix', 'path')({ prefix: 'notes', depth: 2 })).toEqual({ path: 'notes', depth: 2 });
    expect(spaces({ space: 'proj-hive', query: 'x' })).toEqual({ spaces: ['proj-hive'], query: 'x' });
    expect(spaces({ query: 'x' })).toEqual({ query: 'x' });
  });

  it('the same value twice is fine, two values are an error that names both fields', () => {
    expect(spaces({ space: 'a', spaces: ['a'] })).toEqual({ spaces: ['a'] });
    expect(problem(() => spaces({ space: 'a', spaces: ['b'] }))).toBe('invalid_input: Input is invalid: space: contradicts spaces; pass only one of them.');
  });
});

describe('documentAddress', () => {
  it.each([
    [{ path: 'proj-hive/notes/a.md' }, { space: 'proj-hive', path: 'notes/a.md' }],
    [{ id: 'proj-hive/notes/a.md' }, { space: 'proj-hive', path: 'notes/a.md' }],
    [{ id: 'proj-hive/a.md', path: 'a.md' }, { space: 'proj-hive', path: 'a.md' }],
    [{ space: 'proj-hive', id: 'notes/a.md' }, { space: 'proj-hive', path: 'notes/a.md' }],
    [{ space: 'proj-hive', id: 'a.md' }, { space: 'proj-hive', path: 'a.md' }],
  ])('%j → %j', (input, canonical) => {
    expect(documentAddress(input)).toEqual(canonical);
  });

  it.each([
    [{ id: ID }],
    [{ space: 'proj-hive', path: 'notes/a.md' }],
    [{ space: 'proj-hive', path: 'proj-hive/a.md' }],
    [{ id: ID, space: 'proj-hive', path: 'a.md' }],
    [{ path: 'a.md' }],
    [{ path: '/a.md' }],
    [{ id: 'a.md' }],
    [{ id: 7, path: 'proj-hive/a.md' }],
  ])('%j is left as it is', (input) => {
    expect(documentAddress(input)).toEqual(input);
  });

  it('an address in id that contradicts path is an error', () => {
    // a.md of the space, or proj-hive/a.md in it: a delete must not guess.
    expect(problem(() => documentAddress({ space: 'proj-hive', id: 'proj-hive/a.md' }))).toBe('invalid_input: Input is invalid: id: is ambiguous next to space: pass space and path, the path without the space.');
    expect(problem(() => documentAddress({ id: 'proj-hive/a.md', path: 'b.md' }))).toBe('invalid_input: Input is invalid: id: contradicts path; pass only one of them.');
  });
});

describe('folderAddress', () => {
  it.each([
    [{ path: 'proj-hive' }, { space: 'proj-hive' }],
    [{ path: 'proj-hive/' }, { space: 'proj-hive' }],
    [{ path: 'proj-hive/notes/', depth: 2 }, { space: 'proj-hive', path: 'notes', depth: 2 }],
    [{ space: 'proj-hive', path: 'notes' }, { space: 'proj-hive', path: 'notes' }],
    [{}, {}],
  ])('%j → %j', (input, canonical) => {
    expect(folderAddress(input)).toEqual(canonical);
  });
});

describe('singleEdit', () => {
  it('flat old_text and new_text are one edit', () => {
    expect(singleEdit({ id: ID, old_text: 'a', new_text: 'b' })).toEqual({ id: ID, edits: [{ old_text: 'a', new_text: 'b' }] });
    expect(singleEdit({ id: ID })).toEqual({ id: ID });
  });

  it('flat fields next to edits are refused, also when they agree', () => {
    expect(problem(() => singleEdit({ edits: [{ old_text: 'a', new_text: 'b' }], old_text: 'a', new_text: 'b' }))).toBe(
      'invalid_input: Input is invalid: edits: pass either edits, or old_text and new_text for one edit, not both.',
    );
  });
});

describe('canonicalInput', () => {
  it('applies the aliases in order and leaves non-objects to the validation', () => {
    expect(canonicalInput([renamed('prefix', 'path'), folderAddress], { prefix: 'proj-hive/notes' })).toEqual({ space: 'proj-hive', path: 'notes' });
    for (const raw of [null, 'x', [1]]) expect(canonicalInput([folderAddress], raw)).toBe(raw);
    expect(canonicalInput(undefined, { path: 'x' })).toEqual({ path: 'x' });
  });
});
