import { localeTag, t } from "../i18n";
import type { PlannedRow } from "../types/klanker";

/** The time of an entry as a person sets it. `other` keeps a rule that these
 *  controls cannot show. */
export interface When {
  repeat: "once" | "daily" | "workdays" | "weekly" | "monthly" | "other";
  date: string;
  time: string;
  weekday: number;
  day: number;
  cron: string;
}

export const formatDate = (date: Date, options: Intl.DateTimeFormatOptions) =>
  Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat(localeTag(), options).format(date);
const pad = (n: number) => String(n).padStart(2, "0");
const dateOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeOf = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function EMPTY_WHEN(now = new Date()): When {
  const next = new Date(now.getTime() + 3_600_000);
  return { repeat: "once", date: dateOf(next), time: timeOf(next), weekday: 1, day: 1, cron: "" };
}

export function readWhen(row: Pick<PlannedRow, "at" | "cron">): When {
  const base = EMPTY_WHEN();
  if (row.at) {
    const at = new Date(row.at);
    return Number.isNaN(at.getTime()) ? base : { ...base, date: dateOf(at), time: timeOf(at) };
  }
  const other: When = { ...base, repeat: "other", cron: row.cron };
  const match = /^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|1-5|[0-7])$/.exec(row.cron.trim());
  if (!match) return other;
  const [, minute, hour, day, weekday] = match;
  const at: When = { ...base, time: `${pad(Number(hour))}:${pad(Number(minute))}` };
  if (day !== "*") return weekday === "*" && Number(day) <= 28 ? { ...at, repeat: "monthly", day: Number(day) } : other;
  if (weekday === "*") return { ...at, repeat: "daily" };
  if (weekday === "1-5") return { ...at, repeat: "workdays" };
  return { ...at, repeat: "weekly", weekday: Number(weekday) % 7 };
}

export function whenFields(when: When): { at: string } | { cron: string } {
  if (when.repeat === "once") return { at: new Date(`${when.date}T${when.time}`).toISOString() };
  if (when.repeat === "other") return { cron: when.cron.trim() };
  const [hour, minute] = when.time.split(":").map(Number);
  const days = { daily: "* * *", workdays: "* * 1-5", weekly: `* * ${when.weekday}`, monthly: `${when.day} * *` }[when.repeat];
  return { cron: `${minute} ${hour} ${days}` };
}

/** "Every day 06:00", with the zone only when it is not the one of the reader. */
export function whenText(row: Pick<PlannedRow, "at" | "cron" | "timezone" | "next_run">): string {
  if (row.at) return formatDate(new Date(row.at), { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const when = readWhen(row);
  const zone = row.timezone && row.timezone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? ` (${row.timezone})` : "";
  switch (when.repeat) {
    case "daily": return `${t("Every day")} ${when.time}${zone}`;
    case "workdays": return `${t("Monday to Friday")} ${when.time}${zone}`;
    case "weekly": return `${formatDate(new Date(2024, 0, 7 + when.weekday), { weekday: "long" })} ${when.time}${zone}`;
    case "monthly": return `${t("Every month on day {day}", { day: when.day })} ${when.time}${zone}`;
    default: return row.next_run
      ? t("next {time}", { time: formatDate(new Date(row.next_run), { weekday: "short", hour: "2-digit", minute: "2-digit" }) })
      : row.cron;
  }
}
