// Unsaved editor text, kept in this browser (localStorage) until it is saved, discarded, 14 days old or its owner logs
// out. Every editing session has a slot of its own, so an older draft nobody decided on is never overwritten by newer
// typing. A slot's key names its owner: one principal's drafts are never read for another. Storage may be full or
// disabled: then the text stays in memory, `draftKept` says so, and editing goes on.
import { newRequestId } from './edit';

export interface Draft {
  text: string;
  /** The revision the edit started from; 0 for a new document. */
  baseRev: number;
  path: string;
  /** When it was last typed in. */
  at: number;
}
export interface StoredDraft extends Draft {
  key: string;
}

const PREFIX = 'brain.draft:';
const TTL = 14 * 86_400_000;
const WRITE_EVERY = 500;

/** Not in localStorage yet, or refused by it. */
const waiting = new Map<string, Draft>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** `target`: the document id, or `new:<space>` for a document that does not exist yet. */
const prefixOf = (owner: string, target?: string) => PREFIX + JSON.stringify(target === undefined ? [owner] : [owner, target]).slice(0, -1) + ',';
export const newDraftKey = (owner: string, target: string) => `${prefixOf(owner, target)}"${newRequestId()}"]`;

export function keepDraft(key: string, draft: Draft): void {
  waiting.set(key, draft);
  timer ??= setTimeout(flushDrafts, WRITE_EVERY);
}

export function flushDrafts(): void {
  clearTimeout(timer);
  timer = undefined;
  for (const [key, draft] of waiting) {
    try {
      localStorage.setItem(key, JSON.stringify(draft));
      waiting.delete(key);
    } catch {
      // full or disabled: an outdated copy must not pass for the current text
      remove(key);
    }
  }
}

/** Whether the latest text of this slot is in localStorage (call after flushDrafts). */
export const draftKept = (key: string) => !waiting.has(key);

export function dropDraft(key: string): void {
  waiting.delete(key);
  remove(key);
}

/** The drafts of one principal, of one target or of all, the newest first. Expired and unreadable ones are removed. */
export function draftsOf(owner: string, target?: string): StoredDraft[] {
  flushDrafts();
  dropExpiredDrafts();
  const mine = prefixOf(owner, target);
  const all = new Map<string, Draft | null>([...storedKeys().map((k) => [k, parse(k)] as const), ...waiting]);
  return [...all]
    .filter((e): e is [string, Draft] => e[0].startsWith(mine) && e[1] !== null)
    .map(([key, d]) => ({ ...d, key }))
    .sort((a, b) => b.at - a.at);
}

export function dropDraftsOf(owner: string): void {
  for (const d of draftsOf(owner)) dropDraft(d.key);
}

export function dropExpiredDrafts(now = Date.now()): void {
  for (const k of storedKeys()) {
    const d = parse(k);
    if (!d || now - d.at > TTL) remove(k);
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // disabled storage holds nothing
  }
}

function storedKeys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
  } catch {
    return [];
  }
}

function parse(key: string): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Draft> | null;
    const ok = typeof d?.text === 'string' && typeof d.baseRev === 'number' && typeof d.path === 'string' && typeof d.at === 'number';
    return ok ? (d as Draft) : null;
  } catch {
    return null;
  }
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', flushDrafts);
