/** The agent to keep selected in a workspace. Its lead always counts, also
 *  when the list does not name it: the list leaves out agents that are marked
 *  as deleted, and the lead's chats go on all the same. */
export function settleAgent(rows: { id: string }[] | undefined, selected: string, lead: string): string {
  if (!rows?.length || selected === lead || rows.some((row) => row.id === selected)) return selected;
  return lead;
}
