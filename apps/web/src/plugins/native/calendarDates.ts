export interface CalendarEvent {
  summary?: string;
  dtstart_local?: string;
  dtend_local?: string;
  all_day?: boolean;
  location?: string;
  description?: string;
  calendar?: string;
  href?: string;
  etag?: string;
  repeats?: boolean;
}

export interface MonthCells {
  first: Date;
  start: Date;
  end: Date;
  days: Date[];
}

export function iso(day: Date): string {
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

export function plusDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
}

export function weekStart(day: Date): Date {
  return plusDays(day, -((day.getDay() + 6) % 7));
}

/** Days an event touches. The end is not part of it (RFC 5545). */
export function onDay(event: Pick<CalendarEvent, "dtstart_local" | "dtend_local" | "all_day">, day: string): boolean {
  const start = event.dtstart_local || "";
  const end = event.dtend_local || start;
  const next = iso(plusDays(new Date(`${day}T00:00`), 1));
  if (event.all_day) return start < next && (end > day || start === day);
  return start.slice(0, 10) < next && (end.slice(0, 19) > `${day}T00:00:00` || start.slice(0, 10) === day);
}

export function hours(event: Pick<CalendarEvent, "dtstart_local" | "dtend_local" | "all_day">, day: string, allDayLabel = "All day"): string {
  if (event.all_day) return allDayLabel;
  const start = event.dtstart_local || "";
  const from = start.slice(0, 10) === day ? start.slice(11, 16) : "…";
  const end = event.dtend_local || "";
  const to = end.slice(0, 10) === day ? end.slice(11, 16) : end ? "…" : "";
  return to ? `${from}–${to}` : from;
}

export function monthCells(cursor: Date): MonthCells {
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const start = weekStart(first);
  const inMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const lead = (first.getDay() + 6) % 7;
  const count = Math.ceil((lead + inMonth) / 7) * 7;
  return {
    first,
    start,
    end: plusDays(start, count),
    days: Array.from({ length: count }, (_, index) => plusDays(start, index)),
  };
}

export function sortCalendarEvents(events: CalendarEvent[]): CalendarEvent[] {
  return [...events].sort((a, b) => Number(b.all_day) - Number(a.all_day) || (a.dtstart_local || "").localeCompare(b.dtstart_local || ""));
}
