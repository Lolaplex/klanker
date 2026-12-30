import type { OverviewCard, OverviewLaterItem, OverviewWorkspace } from "./services/overviewApi";

/** Fill the short later lists of the overview with every task, each in its own workspace. */
export function allLater(rows: OverviewWorkspace[], items: OverviewLaterItem[]): OverviewWorkspace[] {
  return rows.map((ws) => ({
    ...ws,
    cards: ws.cards.map((card) => (card.kind === "later" ? { ...card, items: items.filter((item) => item.workspace === ws.id) } : card)),
  }));
}

/** Balanced row split: as few rows as possible, never wider than perRow,
 *  smaller rows first. Four or more stacks use at least two rows so one
 *  oversized row never dominates the overview. */
export function gridRows(count: number, perRow = 4): number[] {
  const width = Math.max(1, Math.floor(perRow));
  const total = Math.max(0, Math.floor(count));
  if (!total) return [];
  const rows = Math.max(total >= 4 ? 2 : 1, Math.ceil(total / width));
  const base = Math.floor(total / rows);
  const larger = total % rows;
  return Array.from({ length: rows }, (_, index) => base + (index >= rows - larger ? 1 : 0));
}

/** Everything a turn can leave behind counts as a result. */
export const FINISHED: ReadonlySet<string> = new Set(["result", "images", "answer"]);

function priority(card: OverviewCard, seen: (card: OverviewCard) => boolean): number {
  if (card.kind === "waiting") return 0;
  if (FINISHED.has(card.kind) && !seen(card)) return 1;
  if (card.kind === "work" || card.kind === "team") return 2;
  if (card.kind === "date") return 3;
  if (card.kind === "goal") return 4;
  if (card.kind === "later") return 5;
  return 6;
}

/** Stable priority order for the front of a workspace stack. `seen` is the
 *  caller's read-state oracle; fresh results lead, read results trail. */
export function orderCards(cards: readonly OverviewCard[], seen: (card: OverviewCard) => boolean): OverviewCard[] {
  return cards
    .map((card, index) => ({ card, index, priority: priority(card, seen) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((row) => row.card);
}

/** Something is open while a card waits, runs or is planned, or a result is unread. */
export function hasOpenCard(cards: readonly OverviewCard[], seen: (card: OverviewCard) => boolean): boolean {
  return cards.some((card) => !FINISHED.has(card.kind) || !seen(card));
}

export const HIDDEN_STACKS_STORAGE_KEY = "klanker.overview.hiddenStacks";

export function loadHiddenStacks(): string[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(HIDDEN_STACKS_STORAGE_KEY) || "[]");
    return Array.isArray(rows) ? rows.filter((id): id is string => typeof id === "string" && !!id) : [];
  } catch {
    return [];
  }
}

export function saveHiddenStacks(ids: readonly string[]): void {
  try {
    localStorage.setItem(HIDDEN_STACKS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* the choice then lasts until the page is reloaded */
  }
}
