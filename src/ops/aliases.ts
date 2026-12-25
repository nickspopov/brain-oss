// Accepted spellings of input fields, rewritten to the canonical input before validation (OpDef.aliases).
import { invalidInput } from '../core/errors.js';
import { canonicalJson } from '../core/idempotency.js';
import type { InputAlias } from './define.js';

type Input = Record<string, unknown>;

/** Sets `field` from an alias; a canonical field that says something else is an error, the same value is fine. */
function setField(input: Input, alias: string, field: string, value: unknown): void {
  if (input[field] !== undefined && canonicalJson(input[field]) !== canonicalJson(value)) {
    throw invalidInput(alias, `contradicts ${field}; pass only one of them`);
  }
  input[field] = value;
}

/** `alias` is another name of `field`; `convert` adapts the value (`space: "x"` to `spaces: ["x"]`). */
export function renamed(alias: string, field: string, convert: (value: unknown) => unknown = (v) => v): InputAlias {
  return (input) => {
    if (input[alias] === undefined) return input;
    const { [alias]: value, ...rest } = input;
    setField(rest, alias, field, convert(value));
    return rest;
  };
}

const DOC_ID_RE = /^[0-9A-Z]{26}$/;

/** `space/some/path` in two parts, or undefined when it is not of that form. */
function splitAddress(v: unknown): { space: string; path: string } | undefined {
  if (typeof v !== 'string') return undefined;
  const i = v.indexOf('/');
  return i > 0 && i < v.length - 1 ? { space: v.slice(0, i), path: v.slice(i + 1) } : undefined;
}

/**
 * Other spellings of `{ space, path }`: `path: "space/a.md"` without `space`, `id: "space/a.md"`, and `id: "a.md"` next
 * to `space`. `id: "x/a.md"` next to `space: "x"` could mean `a.md` or `x/a.md`, so it is refused. The split is textual: whether the space exists for the caller is decided by the operation.
 */
export const documentAddress: InputAlias = (input) => {
  const { id, ...rest } = input;
  if (typeof id === 'string' && !DOC_ID_RE.test(id)) {
    const address = splitAddress(id);
    if (typeof input.space === 'string') {
      if (address?.space === input.space) throw invalidInput('id', 'is ambiguous next to space: pass space and path, the path without the space');
      setField(rest, 'id', 'path', id);
      return rest;
    }
    if (address && input.space === undefined) {
      setField(rest, 'id', 'path', address.path);
      return { ...rest, space: address.space };
    }
    return input;
  }
  const address = id === undefined && input.space === undefined ? splitAddress(input.path) : undefined;
  return address ? { ...input, ...address } : input;
};

/** `list`: `path` without `space` starts with the space, and may be the space alone. */
export const folderAddress: InputAlias = (input) => {
  if (input.space !== undefined || typeof input.path !== 'string') return input;
  const { path, ...rest } = input;
  const [space, ...folder] = (path as string).replace(/\/+$/, '').split('/');
  return folder.length ? { ...rest, space, path: folder.join('/') } : { ...rest, space };
};

/** `edit`: flat `old_text` and `new_text` are one edit. */
export const singleEdit: InputAlias = (input) => {
  const { old_text, new_text, ...rest } = input;
  if (old_text === undefined && new_text === undefined) return input;
  if (rest.edits !== undefined) throw invalidInput('edits', 'pass either edits, or old_text and new_text for one edit, not both');
  return { ...rest, edits: [{ old_text, new_text }] };
};

/** The input with every alias of the operation resolved. Throws invalid_input on a contradiction. */
export function canonicalInput(aliases: readonly InputAlias[] | undefined, raw: unknown): unknown {
  if (!aliases || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return aliases.reduce<Readonly<Input>>((input, alias) => alias(input), raw as Input);
}
