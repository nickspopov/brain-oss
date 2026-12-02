// Last read per caller and document, in memory: whether the caller saw the whole revision it may
// write against. Feeds the shrink warning of `write`; never refuses anything. Bounded like the
// orientation state: a sliding TTL and at most MAX_KEYS entries (oldest dropped first).
import type { Core } from './context.js';

export interface LastRead {
  rev: number;
  partial: boolean;
  expiresAt: number;
}

export const READ_STATE_TTL_MS = 30 * 60 * 1000;
const MAX_KEYS = 10_000;

const states = new WeakMap<Core, Map<string, LastRead>>();

function mapOf(core: Core): Map<string, LastRead> {
  let m = states.get(core);
  if (!m) {
    m = new Map();
    states.set(core, m);
  }
  return m;
}

/** Remembers the caller's last content read of a document (`who`: token, session or principal). */
export function noteRead(core: Core, who: string, docId: string, rev: number, partial: boolean): void {
  const m = mapOf(core);
  const key = `${who}\u0000${docId}`;
  m.delete(key);
  if (m.size >= MAX_KEYS) {
    const first = m.keys().next();
    if (!first.done) m.delete(first.value);
  }
  m.set(key, { rev, partial, expiresAt: core.now() + READ_STATE_TTL_MS });
}

/** The caller's last content read of the document, if still within the TTL. */
export function lastRead(core: Core, who: string, docId: string): LastRead | undefined {
  const m = mapOf(core);
  const key = `${who}\u0000${docId}`;
  const r = m.get(key);
  if (r && r.expiresAt <= core.now()) {
    m.delete(key);
    return undefined;
  }
  return r;
}
