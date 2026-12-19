/** Append an incoming draft without overwriting text the user already typed. */
export function appendComposerDraft(existing: string, draft: string): string {
  const incoming = (draft || "").replace(/\r\n?/g, "\n").trim();
  if (!incoming) return existing;
  if (!existing.trim()) return incoming;
  return `${existing.replace(/\s+$/u, "")}\n\n${incoming}`;
}
