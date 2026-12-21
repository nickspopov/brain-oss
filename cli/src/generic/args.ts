// `brain <op> --field value …`: flags from the op's input schema. Strings, numbers and booleans are plain flags
// (`--no-<field>` for false); every field also takes `--<field>-json <JSON>` (objects, arrays, null, unions).
import { parseArgs } from 'node:util';
import { usageError } from '../exit.js';
import { refusedNames, sensitiveRefusal, type JsonSchema } from './discovery.js';

type Kind = 'string' | 'number' | 'integer' | 'boolean' | 'json';

/** Flags of the generic commands themselves: a field with one of these names is set with `--<field>-json`. */
export const OWN_FLAGS: ReadonlySet<string> = new Set(['json', 'profile', 'help', 'input']);

const obj = (v: unknown): JsonSchema | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonSchema) : undefined);

/** Scalar kind of a field (nullable allowed: null only via -json), or `json`. */
function kindOf(s: JsonSchema): Kind {
  const variants = Array.isArray(s.anyOf) ? s.anyOf.map(obj).filter((x): x is JsonSchema => !!x && x.type !== 'null') : [s];
  if (variants.length !== 1) return 'json';
  const t = variants[0]!.type;
  return t === 'string' || t === 'number' || t === 'integer' || t === 'boolean' ? t : 'json';
}

export interface Field {
  name: string;
  kind: Kind;
  required: boolean;
  description: string;
}

/** The flag fields; sensitive ones (marked or on the fallback list) are neither listed nor parsed. */
export function fieldsOf(schema: JsonSchema): Field[] {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const hidden = refusedNames(schema);
  return Object.entries(obj(schema.properties) ?? {}).filter(([name]) => !hidden.has(name.toLowerCase())).map(([name, v]) => {
    const s = obj(v) ?? {};
    return { name, kind: OWN_FLAGS.has(name) ? 'json' : kindOf(s), required: required.has(name), description: typeof s.description === 'string' ? s.description : '' };
  });
}

/** Parses the flags into the op input plus the generic options. Error texts never quote an argument. */
export function parseOpArgs(args: string[], schema: JsonSchema, usage: string): { input: Record<string, unknown>; json: boolean; profile?: string; help: boolean } {
  // A sensitive field has no flag; naming one gets the fixed refusal (never the value), not a generic usage error.
  const hidden = refusedNames(schema);
  for (const a of args) {
    if (a === '--') break;
    const m = /^--(?:no-)?([^=]+?)(?:-json)?(?:=|$)/.exec(a);
    if (m && hidden.has(m[1]!.toLowerCase())) throw usageError(sensitiveRefusal(m[1]!.toLowerCase()));
  }
  const fields = fieldsOf(schema);
  const options: Record<string, { type: 'string' | 'boolean' }> = { json: { type: 'boolean' }, profile: { type: 'string' }, help: { type: 'boolean' } };
  for (const f of fields) {
    if (f.kind !== 'json') options[f.name] = { type: f.kind === 'boolean' ? 'boolean' : 'string' };
    options[`${f.name}-json`] = { type: 'string' };
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({ args, options, strict: true, allowPositionals: false, allowNegative: true }).values as Record<string, string | boolean | undefined>;
  } catch {
    throw usageError(`invalid arguments; usage: ${usage}`);
  }
  const input: Record<string, unknown> = {};
  for (const f of fields) {
    const plain = f.kind === 'json' ? undefined : values[f.name];
    const raw = values[`${f.name}-json`];
    if (plain !== undefined && raw !== undefined) throw usageError(`--${f.name} and --${f.name}-json are both given`);
    if (typeof raw === 'string') {
      try {
        input[f.name] = JSON.parse(raw);
      } catch {
        // JSON.parse messages quote their input: never shown.
        throw usageError(`--${f.name}-json: not valid JSON`);
      }
    } else if (plain !== undefined) {
      if (f.kind === 'number' || f.kind === 'integer') {
        const n = typeof plain === 'string' && plain.trim() !== '' ? Number(plain) : NaN;
        if (!Number.isFinite(n) || (f.kind === 'integer' && !Number.isInteger(n))) throw usageError(`--${f.name}: expects ${f.kind === 'integer' ? 'an integer' : 'a number'}`);
        input[f.name] = n;
      } else input[f.name] = plain;
    }
  }
  return { input, json: values.json === true, ...(typeof values.profile === 'string' ? { profile: values.profile } : {}), help: values.help === true };
}
