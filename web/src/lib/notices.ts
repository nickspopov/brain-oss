// The one line a screen passes to the next one ("Moved."), as a code in the history entry. The browser keeps that entry for
// the tab, across reloads and whoever signs in next, so nothing in it may name a document, a space or a person: the code
// stands for a fixed text here, and all it may carry is a revision number.
import { tx } from '../i18n';

const LINES = {
  saved: (rev: number) => tx.editPage.saved(rev),
  unchanged: tx.editPage.unchanged,
  reverted: (rev: number) => tx.docActions.revertDone(rev),
  revertUnchanged: tx.docActions.revertUnchanged,
  moved: tx.docActions.moved,
  deleted: tx.docActions.deleted,
  spaceCreated: tx.spacesAdmin.created,
  spaceRenamed: tx.spacesAdmin.renamed,
  agentCreated: tx.principals.agentCreated,
  personCreated: tx.principals.created,
};

/** The state for `navigate(to, { state })`; components/DocActions `Notice` shows its line there. */
export function notice(code: keyof typeof LINES, rev?: number): { notice: string; rev?: number } {
  return rev === undefined ? { notice: code } : { notice: code, rev };
}

/** The line of a history entry; none for anything but a code, such as the whole text that versions up to 0.9.0 kept. */
export function noticeLine(state: unknown): string | undefined {
  const { notice: code, rev } = (state ?? {}) as { notice?: unknown; rev?: unknown };
  if (typeof code !== 'string' || !Object.hasOwn(LINES, code)) return undefined;
  const line = LINES[code as keyof typeof LINES];
  if (typeof line === 'string') return line;
  return typeof rev === 'number' ? line(rev) : undefined;
}
