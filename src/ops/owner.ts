// The owner of this Brain in agent-facing texts: the BRAIN_OWNER name, or neutral wording without it.

/** Placeholder in operation summaries and descriptions; replaced with ownerRef() where tool texts are served. */
export const OWNER = '{owner}';

/** How agent-facing texts refer to the owner: the BRAIN_OWNER name, or `the owner` when BRAIN_OWNER is unset. */
export function ownerRef(owner: string | null, code = false): string {
  if (owner === null) return 'the owner';
  return code ? `\`${owner}\`` : owner;
}

export function withOwner(text: string, owner: string | null): string {
  return text.replaceAll(OWNER, ownerRef(owner));
}
