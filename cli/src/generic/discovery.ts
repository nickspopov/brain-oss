// The caller's operations from its OpenAPI document, and what the generic commands refuse to call.
// Pure functions: the CI comparison (test/client/cli-parity.test.ts) runs this same code against MCP tools/list.

export type JsonSchema = Record<string, unknown>;

export interface OpInfo {
  name: string;
  summary: string;
  description: string;
  /** `x-brain-adapters`: MCP tools/list shows the op when it has `mcp`. */
  adapters: string[];
  /** `x-brain-credential`: the answer is a secret (a token, a webhook secret). */
  credential: boolean;
  input: JsonSchema;
}

export const OP_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const OPS_PREFIX = '/api/v1/ops/';

const obj = (v: unknown): JsonSchema | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonSchema) : undefined);

/**
 * Operations of the document: only `POST /api/v1/ops/{name}` entries whose operationId is that name. Byte routes
 * (raw documents, files, exports, the inbox poll) are never taken from discovery.
 */
export function opsOf(doc: JsonSchema): OpInfo[] {
  const out: OpInfo[] = [];
  for (const [path, item] of Object.entries(obj(doc.paths) ?? {})) {
    if (!path.startsWith(OPS_PREFIX)) continue;
    const name = path.slice(OPS_PREFIX.length);
    const post = obj(obj(item)?.post);
    if (!OP_NAME_RE.test(name) || !post || post.operationId !== name) continue;
    const adapters = Array.isArray(post['x-brain-adapters']) ? post['x-brain-adapters'].filter((a): a is string => typeof a === 'string') : [];
    const body = obj(obj(obj(obj(post.requestBody)?.content)?.['application/json'])?.schema) ?? {};
    out.push({
      name,
      summary: typeof post.summary === 'string' ? post.summary : '',
      description: typeof post.description === 'string' ? post.description : '',
      adapters,
      credential: post['x-brain-credential'] === true,
      input: body,
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** What `brain ops` lists: MCP tools/list for the same token, or with `all` every REST operation of the caller. */
export function projection(doc: JsonSchema, all = false): OpInfo[] {
  return opsOf(doc).filter((op) => all || op.adapters.includes('mcp'));
}

/** Ops whose answer is a credential, refused even if a server forgot `x-brain-credential`. */
export const DENY: ReadonlySet<string> = new Set(['admin_token_issue', 'admin_agent_connect', 'admin_webhook_create', 'admin_webhook_update']);

export const SECRET_REFUSAL = 'secret_* operations are only available through brain secret (see brain help).';

/** Refusal by name alone, before anything is fetched. */
export function refusalByName(name: string): string | null {
  if (name.startsWith('secret_')) return SECRET_REFUSAL;
  if (DENY.has(name)) return `${name} returns a credential and is not callable from brain; use the web UI.`;
  return null;
}

/** Refusal of a discovered op. */
export function refusal(op: OpInfo): string | null {
  return refusalByName(op.name) ?? (op.credential ? `${op.name} returns a credential and is not callable from brain; use the web UI.` : null);
}

export const SENSITIVE = 'x-brain-sensitive';

function marked(s: JsonSchema): boolean {
  if (s[SENSITIVE] === true) return true;
  return [s.anyOf, s.oneOf, s.allOf].some((list) => Array.isArray(list) && list.some((x) => obj(x) !== undefined && marked(obj(x)!)));
}

/** Lower-cased names of every field marked `x-brain-sensitive` anywhere in the schema. */
export function sensitiveNames(schema: JsonSchema): Set<string> {
  const out = new Set<string>();
  const visit = (s: JsonSchema | undefined, depth: number): void => {
    if (!s || depth > 32) return;
    for (const [k, v] of Object.entries(obj(s.properties) ?? {})) {
      const p = obj(v);
      if (!p) continue;
      if (marked(p)) out.add(k.toLowerCase());
      visit(p, depth + 1);
    }
    for (const key of ['items', 'additionalProperties']) visit(obj(s[key]), depth + 1);
    for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
      const list = s[key];
      if (Array.isArray(list)) for (const x of list) visit(obj(x), depth + 1);
    }
  };
  visit(schema, 0);
  return out;
}

/** Refused even when the schema has no `x-brain-sensitive` mark (servers before contract 1.25). */
export const SENSITIVE_FALLBACK: ReadonlySet<string> = new Set(['password', 'new_password', 'current_password', 'secret', 'token']);

/** What the generic commands never send, list or parse: the marked names plus the fallback names. */
export function refusedNames(schema: JsonSchema): Set<string> {
  return new Set([...SENSITIVE_FALLBACK, ...sensitiveNames(schema)]);
}

/**
 * The first key of the input, at any depth, that matches a sensitive field name (case-insensitively); null if none.
 * Path-agnostic on purpose: a misplaced or differently cased key is refused too, not sent for the server to reject.
 */
export function sensitiveKey(input: unknown, names: Set<string>): string | null {
  if (names.size === 0) return null;
  const stack: unknown[] = [input];
  while (stack.length) {
    const v = stack.pop();
    if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        const hit = names.has(k.toLowerCase());
        if (hit) return k.toLowerCase();
        stack.push(x);
      }
    }
  }
  return null;
}

export function sensitiveRefusal(field: string): string {
  return `the input sets ${field}, a sensitive field (a password or secret): set it in the web UI, never from the command line or a file.`;
}
