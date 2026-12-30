import { slugify } from "./components/agentOps";
import type { TeamOrder } from "./components/TeamStartSheet";
import { t as tr } from "./i18n";
import { api } from "./services/api";
import type { StartPick } from "./services/overviewApi";
import type { PersonaRow } from "./components/KlankerList";
import type { KlankerInstance } from "./types/klanker";

/** What the start page chat is told when nobody was picked. */
export function askForTeam(order: TeamOrder, workspace: string): string {
  const text = tr("Put a team together in the workspace {name} and start it on this:", { name: workspace });
  return [`${text}\n${order.text}`, order.how].filter(Boolean).join("\n\n");
}

/** Save the team when it got a name, and start its chat. */
export async function launchTeam(
  instance: KlankerInstance,
  ws: string,
  order: TeamOrder,
  personas: PersonaRow[],
  pick: StartPick,
): Promise<{ session: string; lead: string; team: string; saved: boolean }> {
  let id = order.teamId || "";
  const saved = !id && !!order.saveAs;
  if (saved) {
    const base = slugify(order.saveAs || "") || "team";
    id = base;
    for (let n = 2; personas.some((row) => row.id === id); n += 1) id = `${base}-${n}`;
    await api.saveTeam(instance, ws, id, {
      name: order.saveAs || id, members: order.members, lead: order.members[0], limit: order.limit, system_append: order.how,
    });
  }
  if (!id) {
    const started = await api.startTeamChat(instance, ws, { ...order, ...pick });
    return { ...started, team: JSON.stringify({ members: order.members }), saved };
  }
  const { session } = await api.startTeam(instance, id, { workspace: ws, text: order.text, ...pick });
  return { session, lead: personas.find((row) => row.id === id)?.team?.lead || order.members[0], team: id, saved };
}
