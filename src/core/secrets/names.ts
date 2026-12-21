// Names of the secrets in a secret channel (`secret_*`, contract 1.25): one strict rule shared by the server and
// the `brain` CLI (which bundles this file), so a name is refused before any network call on either side.
// A name is metadata: it is audited and shown to both parties, so it must never be a value (a mis-pasted key).
// Pure: no I/O, no imports beyond the scanner rules.
import { scanText } from './scan.js';

export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const MAX_SECRET_NAMES = 32;

/** Names that change how a shell, a runtime or a tool behaves when set in an environment. */
const DENIED_EXACT: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'IFS',
  'ENV',
  'BASH_ENV',
  'SHELLOPTS',
  'PROMPT_COMMAND',
  'NODE_OPTIONS',
  'NODE_PATH',
  'RUBYOPT',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
]);
const DENIED_PREFIX: readonly string[] = ['LD_', 'DYLD_', 'PYTHON', 'PERL5', 'GIT_'];

/** Why a name is refused, or `null` when it is fine. The reason never quotes the name. */
export function secretNameProblem(name: string): string | null {
  if (!SECRET_NAME_RE.test(name)) return 'must match ^[A-Z_][A-Z0-9_]{0,63}$';
  // `npm_config_*` is lowercase and so already refused by the pattern; kept for clarity of the rule.
  if (DENIED_EXACT.has(name) || DENIED_PREFIX.some((p) => name.startsWith(p)) || name.toLowerCase().startsWith('npm_config_')) {
    return 'is a reserved environment name';
  }
  if (scanText(name, 'path').length > 0) return 'looks like a secret value, not a name';
  return null;
}

/** Problems of a whole list (index → reason): empty, too many, duplicates, bad names. */
export function secretNamesProblems(names: readonly string[]): { index: number | null; reason: string }[] {
  const out: { index: number | null; reason: string }[] = [];
  if (names.length === 0) out.push({ index: null, reason: 'must not be empty' });
  if (names.length > MAX_SECRET_NAMES) out.push({ index: null, reason: `must have at most ${MAX_SECRET_NAMES} items` });
  const seen = new Set<string>();
  names.forEach((n, i) => {
    const p = secretNameProblem(n);
    if (p) out.push({ index: i, reason: p });
    else if (seen.has(n)) out.push({ index: i, reason: 'is a duplicate' });
    seen.add(n);
  });
  return out;
}

/** The order-free form used in the AAD and for comparisons. */
export function sortedNames(names: readonly string[]): string[] {
  return [...names].sort();
}
