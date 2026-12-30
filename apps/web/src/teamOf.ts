import { t } from "./i18n";
import type { ChatMessage, TeamManifest } from "./types/klanker";

/** The team of a chat: a saved team by its id, or the members kept in the chat itself. */
export function teamOf(
  value: string | undefined,
  personas: { id: string; team?: TeamManifest }[],
): TeamManifest | undefined {
  if (!value) return undefined;
  if (!value.startsWith("{")) return personas.find((row) => row.id === value)?.team;
  try {
    const row = JSON.parse(value) as Partial<TeamManifest>;
    const members = Array.isArray(row.members) ? row.members.filter((id): id is string => typeof id === "string" && !!id) : [];
    if (!members.length) return undefined;
    return { members, lead: typeof row.lead === "string" && row.lead ? row.lead : members[0], limit: row.limit };
  } catch {
    return undefined;
  }
}

function addresses(text: string, name: string): boolean {
  const at = text.toLowerCase().indexOf(`@${name.toLowerCase()}`);
  if (at < 0) return false;
  const rest = text.slice(at + 1 + name.length);
  return !/^[\p{L}\p{N}_]/u.test(rest) || addresses(rest, name);
}

/** The closing message of a team that has ended, and how many it took. Same rule
 *  as the server: a team ends when its lead names nobody, or has summed up. */
export function teamEnd(
  messages: ChatMessage[],
  team: { members: string[]; lead: string; speakers: { id: string; name?: string }[] } | undefined,
): { id: string; count: number } | undefined {
  const last = messages[messages.length - 1];
  if (!team || !last?.content || last.role !== "klanker" || last.teamLine || (last.persona || team.lead) !== team.lead) return undefined;
  let start = messages.length - 1;
  while (start >= 0 && messages[start].role !== "user") start -= 1;
  const turn = messages.slice(start + 1);
  const names = team.members.filter((id) => id !== team.lead).flatMap((id) => {
    const name = team.speakers.find((row) => row.id === id)?.name || "";
    return [id, name, name.split(/\s+/)[0]].filter(Boolean);
  });
  const summedUp = turn.some((row) => row.teamLine === t("The lead sums up"));
  if (!summedUp && names.some((name) => addresses(last.content, name))) return undefined;
  return { id: last.id, count: turn.filter((row) => row.role === "klanker" && !row.teamLine && row.content).length };
}
