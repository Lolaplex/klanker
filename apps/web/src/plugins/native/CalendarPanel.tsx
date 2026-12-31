import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import SurfaceShell, { surfaceBtnClass, surfaceBtnPrimaryClass, surfaceCardClass, surfaceIconBtnClass } from "../../components/SurfaceShell";
import { activeLang, t as tr, useI18n } from "../../i18n";
import CalendarLinks, {
  calendarErrorText,
  calendarTool,
  type CalendarConnectParams,
  type CalendarConnectionState,
  type CalendarOutsideState,
} from "./CalendarLinks";
import { hours, iso, monthCells, onDay, plusDays, sortCalendarEvents, weekStart, type CalendarEvent } from "./calendarDates";
import { ConfirmButton, pluginInputClass, pluginLabelClass, PluginError, useAction, type NativePluginProps } from "./kit";

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";

interface CalendarRow {
  href: string;
  displayname: string;
  components?: string[];
}

interface CalendarListObject {
  events?: CalendarEvent[];
  unreachable?: string;
}

type CalendarListAnswer = CalendarEvent[] | CalendarListObject;

interface CalendarImportAnswer {
  imported?: number;
  refused?: number;
}

interface RangeInfo {
  key: string;
  start: Date;
  end: Date;
  title: string;
}

interface Flash {
  text: string;
  error: boolean;
}

function rowsForDay(events: CalendarEvent[], day: string): CalendarEvent[] {
  return sortCalendarEvents(events.filter((event) => event.dtstart_local && onDay(event, day)));
}

function formValue(form: HTMLFormElement, name: string): string {
  const field = form.elements.namedItem(name);
  return field && "value" in field ? String((field as { value: unknown }).value) : "";
}

function EventForm({
  bridge,
  calendars,
  target,
  referenceMonday,
  preset,
  onTargetChange,
  onCancel,
  onSaved,
}: {
  bridge: NativePluginProps["bridge"];
  calendars: CalendarRow[];
  target: string;
  referenceMonday: Date;
  preset?: Date;
  onTargetChange: (target: string) => void;
  onCancel: () => void;
  onSaved: (day: string) => Promise<void>;
}) {
  const action = useAction();
  const [allDay, setAllDay] = useState(false);
  const now = new Date();
  const today = preset || (weekStart(now).getTime() === referenceMonday.getTime() ? now : referenceMonday);
  const writable = calendars.filter((row) => !row.components?.length || row.components.includes("VEVENT"));
  const chooseCalendar = writable.length > 1;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const title = formValue(form, "title");
    const day = formValue(form, "day");
    const from = formValue(form, "from");
    const to = formValue(form, "to");
    const place = formValue(form, "place");
    const repeat = formValue(form, "repeat");
    const calendar = chooseCalendar ? formValue(form, "calendar") : "";
    if (!title || !day) return;
    void action.run(async () => {
      if (!allDay && !(from && to > from)) throw new Error(tr("The end must be after the start."));
      await calendarTool<unknown>(bridge, "add", {
        summary: title,
        dtstart: allDay ? day : `${day}T${from}:00`,
        dtend: allDay ? day : `${day}T${to}:00`,
        all_day: allDay,
        location: place,
        timezone: zone,
        repeat,
        calendar,
      });
      await onSaved(day);
    });
  };

  return (
    <form className={`${surfaceCardClass} flex min-w-0 flex-col gap-3 p-3`} onSubmit={submit} data-testid="calendar-event-form">
      <label className={pluginLabelClass}>
        <span>{tr("Title")}</span>
        <input autoFocus className={pluginInputClass} required name="title" />
      </label>
      <div className="flex min-w-0 flex-col gap-2 md:flex-row">
        <label className={pluginLabelClass}>
          <span>{tr("Day")}</span>
          <input className={pluginInputClass} type="date" required defaultValue={iso(today)} name="day" />
        </label>
        <label className={pluginLabelClass}>
          <span>{tr("Starts")}</span>
          <input className={pluginInputClass} type="time" defaultValue="10:00" name="from" disabled={allDay} />
        </label>
        <label className={pluginLabelClass}>
          <span>{tr("Ends")}</span>
          <input className={pluginInputClass} type="time" defaultValue="11:00" name="to" disabled={allDay} />
        </label>
      </div>
      <label className="flex min-h-8 max-md:min-h-10 items-center gap-2 text-[11px] text-ink-secondary">
        <input type="checkbox" name="allDay" checked={allDay} onChange={(event) => setAllDay(event.currentTarget.checked)} />
        <span>{tr("All day")}</span>
      </label>
      <div className="flex min-w-0 flex-col gap-2 md:flex-row">
        <label className={pluginLabelClass}>
          <span>{tr("Repeat")}</span>
          <select className={pluginInputClass} name="repeat" defaultValue="">
            <option value="">{tr("Never")}</option>
            <option value="daily">{tr("Daily")}</option>
            <option value="weekly">{tr("Weekly")}</option>
            <option value="monthly">{tr("Monthly")}</option>
            <option value="yearly">{tr("Yearly")}</option>
          </select>
        </label>
        {chooseCalendar ? (
          <label className={pluginLabelClass}>
            <span>{tr("Calendar")}</span>
            <select className={pluginInputClass} name="calendar" defaultValue={target || undefined} onChange={(event) => onTargetChange(event.currentTarget.value)}>
              {writable.map((row) => <option key={row.href} value={row.href}>{row.displayname}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      <label className={pluginLabelClass}>
        <span>{tr("Place")}</span>
        <input className={pluginInputClass} name="place" />
      </label>
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="submit" disabled={action.busy} className={surfaceBtnPrimaryClass} data-testid="calendar-save-event">{tr("Save")}</button>
        <button type="button" className={surfaceBtnClass} onClick={onCancel}>{tr("Cancel")}</button>
      </div>
      <PluginError>{calendarErrorText(action.error)}</PluginError>
    </form>
  );
}

function EventRow({
  event,
  day,
  rowKey,
  open,
  onToggle,
  onDeleted,
  bridge,
}: {
  event: CalendarEvent;
  day: string;
  rowKey: string;
  open: boolean;
  onToggle: (key: string, open: boolean) => void;
  onDeleted: () => Promise<void>;
  bridge: NativePluginProps["bridge"];
}) {
  const action = useAction();
  const details = [event.location, event.description, event.calendar].filter((text): text is string => Boolean(text));
  return (
    <details
      className="min-w-0"
      open={open}
      onToggle={(toggleEvent) => onToggle(rowKey, toggleEvent.currentTarget.open)}
      data-href={event.href || undefined}
    >
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 px-3 py-2 text-left hover:bg-hover [&::-webkit-details-marker]:hidden">
        <time className="w-20 shrink-0 text-[11px] text-ink-dim">{hours(event, day, tr("All day"))}</time>
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12px] text-ink-primary">{event.summary || "–"}</span>
      </summary>
      <div className="flex min-w-0 flex-col gap-2 px-3 pb-3 pl-[6.25rem]">
        {details.map((text, index) => (
          <p key={`${index}:${text}`} className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink-secondary">{text}</p>
        ))}
        {event.href && event.etag ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <ConfirmButton
              label={tr("Delete")}
              question={event.repeats ? tr("Really delete all dates?") : tr("Really delete?")}
              disabled={action.busy}
              onConfirm={() => void action.run(async () => {
                await calendarTool<unknown>(bridge, "delete", { href: event.href, etag: event.etag });
                await onDeleted();
              })}
            />
          </div>
        ) : null}
        <PluginError>{calendarErrorText(action.error)}</PluginError>
      </div>
    </details>
  );
}

function EventList({
  rows,
  day,
  openRows,
  onToggle,
  onDeleted,
  bridge,
}: {
  rows: CalendarEvent[];
  day: string;
  openRows: ReadonlySet<string>;
  onToggle: (key: string, open: boolean) => void;
  onDeleted: () => Promise<void>;
  bridge: NativePluginProps["bridge"];
}) {
  return (
    <div className="min-w-0 divide-y divide-subtle rounded-lg border border-subtle bg-surface/60">
      {rows.map((event, index) => {
        const rowKey = event.href || `${day}:${event.dtstart_local || ""}:${index}`;
        return (
          <EventRow
            key={`${rowKey}:${day}`}
            event={event}
            day={day}
            rowKey={rowKey}
            open={openRows.has(rowKey)}
            onToggle={onToggle}
            onDeleted={onDeleted}
            bridge={bridge}
          />
        );
      })}
    </div>
  );
}

function DayDetail({
  day,
  events,
  bridge,
  calendars,
  target,
  referenceMonday,
  openRows,
  onToggle,
  onTargetChange,
  onDeleted,
  onSaved,
}: {
  day: string;
  events: CalendarEvent[];
  bridge: NativePluginProps["bridge"];
  calendars: CalendarRow[];
  target: string;
  referenceMonday: Date;
  openRows: ReadonlySet<string>;
  onToggle: (key: string, open: boolean) => void;
  onTargetChange: (target: string) => void;
  onDeleted: () => Promise<void>;
  onSaved: (day: string) => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const rows = rowsForDay(events, day);
  const heading = new Intl.DateTimeFormat(activeLang(), { weekday: "long", day: "numeric", month: "long" }).format(new Date(`${day}T00:00`));
  return (
    <section className="flex min-w-0 flex-col gap-2" data-testid="calendar-day-detail">
      <h2 className={`break-words text-[12px] font-semibold ${day === iso(new Date()) ? "text-ink-primary" : "text-ink-secondary"}`}>{heading}</h2>
      {adding ? (
        <EventForm
          bridge={bridge}
          calendars={calendars}
          target={target}
          referenceMonday={referenceMonday}
          preset={new Date(`${day}T00:00`)}
          onTargetChange={onTargetChange}
          onCancel={() => setAdding(false)}
          onSaved={async (savedDay) => {
            if (live.current) setAdding(false);
            await onSaved(savedDay);
          }}
        />
      ) : null}
      {rows.length ? <EventList rows={rows} day={day} openRows={openRows} onToggle={onToggle} onDeleted={onDeleted} bridge={bridge} /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className={surfaceBtnPrimaryClass} onClick={() => setAdding(true)}>{tr("New event")}</button>
      </div>
    </section>
  );
}

function ImportControl({ onPick }: { onPick: (input: HTMLInputElement) => void }) {
  return (
    <label className={`${surfaceBtnClass} cursor-pointer`} data-testid="calendar-import-label">
      <input type="file" accept=".ics,text/calendar" className="hidden" onChange={(event) => onPick(event.currentTarget)} />
      <span>{tr("Import .ics")}</span>
    </label>
  );
}

export default function CalendarPanel({ bridge }: NativePluginProps) {
  useI18n();
  const live = useRef(true);
  const host = useRef<HTMLDivElement | null>(null);
  const calendarsRef = useRef<CalendarRow[]>([]);
  const loadSequence = useRef(0);
  const [boot, setBoot] = useState<"loading" | "ready" | "error">("loading");
  const [bootError, setBootError] = useState("");
  const [connection, setConnection] = useState<CalendarConnectionState>({});
  const [calendars, setCalendars] = useState<CalendarRow[]>([]);
  const [target, setTarget] = useState("");
  const [page, setPage] = useState<"calendar" | "links">("calendar");
  const [view, setView] = useState<"week" | "month">("week");
  const [monday, setMonday] = useState(() => weekStart(new Date()));
  const [cursor, setCursor] = useState(() => new Date());
  const [selected, setSelected] = useState("");
  const [flash, setFlash] = useState<Flash | null>(null);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [missing, setMissing] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [loadedRangeKey, setLoadedRangeKey] = useState("");
  const [reloadIndex, setReloadIndex] = useState(0);
  const [newOpen, setNewOpen] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const importAction = useAction();
  const lang = activeLang();

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const replaceCalendars = useCallback((rows: CalendarRow[]) => {
    calendarsRef.current = rows;
    setCalendars(rows);
  }, []);

  const reload = useCallback(() => {
    setReloadIndex((index) => index + 1);
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const next = await calendarTool<CalendarConnectionState>(bridge, "connected");
        if (!active) return;
        setConnection(next);
        setBoot("ready");
      } catch (error) {
        if (!active) return;
        setBootError(calendarErrorText(error));
        setBoot("error");
      }
    })();
    return () => { active = false; };
  }, [bridge]);

  const range = useMemo<RangeInfo>(() => {
    if (view === "week") {
      const last = plusDays(monday, 6);
      return {
        key: `week:${iso(monday)}`,
        start: monday,
        end: plusDays(monday, 7),
        title: new Intl.DateTimeFormat(lang, { day: "numeric", month: "long", year: "numeric" }).formatRange(monday, last),
      };
    }
    const cells = monthCells(cursor);
    return {
      key: `month:${iso(cells.start)}:${iso(cells.end)}`,
      start: cells.start,
      end: cells.end,
      title: new Intl.DateTimeFormat(lang, { month: "long", year: "numeric" }).format(cells.first),
    };
  }, [view, monday, cursor, lang]);

  useEffect(() => {
    if (boot !== "ready") return;
    let active = true;
    const mine = ++loadSequence.current;
    setLoading(true);
    setLoadError("");
    void (async () => {
      try {
        const answer = await calendarTool<CalendarListAnswer>(bridge, "list", { start: iso(range.start), end: iso(range.end), timezone: zone });
        const nextEvents = Array.isArray(answer) ? answer : answer.events || [];
        const nextMissing = Array.isArray(answer) ? "" : answer.unreachable || "";
        let rows = calendarsRef.current;
        if (!rows.length) rows = await calendarTool<CalendarRow[]>(bridge, "calendars");
        if (!active || mine !== loadSequence.current) return;
        replaceCalendars(rows);
        setEvents(nextEvents);
        setMissing(nextMissing);
        setLoadedRangeKey(range.key);
        setLoading(false);
      } catch (error) {
        if (!active || mine !== loadSequence.current) return;
        setLoadError(calendarErrorText(error));
        setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [boot, range, reloadIndex, bridge, replaceCalendars]);

  const quietReload = useCallback(() => {
    if (document.hidden) return;
    if (host.current?.querySelector("form")) return;
    const active = document.activeElement;
    if (active && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName)) return;
    reload();
  }, [reload]);

  useEffect(() => {
    if (boot !== "ready") return;
    const timer = window.setInterval(quietReload, 60000);
    const visible = () => { if (!document.hidden) quietReload(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [boot, quietReload]);

  const toggleRow = useCallback((key: string, open: boolean) => {
    setOpenRows((before) => {
      const next = new Set(before);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const clearManualViewState = useCallback(() => {
    setFlash(null);
    setNewOpen(false);
    setOpenRows(new Set());
  }, []);

  const eventSaved = useCallback(async (day: string) => {
    if (!live.current) return;
    const when = new Date(`${day}T00:00`);
    setMonday(weekStart(when));
    setCursor(when);
    setNewOpen(false);
    reload();
  }, [reload]);

  const eventDeleted = useCallback(async () => {
    if (live.current) reload();
  }, [reload]);

  const connect = useCallback(async (params: CalendarConnectParams) => {
    await calendarTool<unknown>(bridge, "connect", { ...params });
    const next = await calendarTool<CalendarConnectionState>(bridge, "connected");
    if (!live.current) return;
    replaceCalendars([]);
    setConnection(next);
    setPage("calendar");
    reload();
  }, [bridge, reload, replaceCalendars]);

  const connectionChanged = useCallback((next: CalendarConnectionState) => {
    if (!live.current) return;
    replaceCalendars([]);
    setConnection(next);
    reload();
  }, [reload, replaceCalendars]);

  const outsideChanged = useCallback((outside: CalendarOutsideState | undefined) => {
    if (!live.current) return;
    setConnection((before) => ({ ...before, outside }));
  }, []);

  const importFile = useCallback((input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    void importAction.run(async () => {
      try {
        const answer = await calendarTool<CalendarImportAnswer>(bridge, "import", { ics_text: await file.text(), calendar: target || "" });
        const imported = answer.imported || 0;
        const refused = answer.refused || 0;
        if (!imported && !refused) throw new Error(tr("No events in this file."));
        const importedText = imported === 1
          ? tr("{count} event imported.", { count: imported })
          : tr("{count} events imported.", { count: imported });
        const refusedText = refused ? ` ${tr("The calendar refused {count}.", { count: refused })}` : "";
        if (live.current) setFlash({ text: importedText + refusedText, error: refused > 0 });
      } catch (error) {
        if (live.current) setFlash({ text: calendarErrorText(error), error: true });
      }
      if (live.current) reload();
    });
  }, [bridge, importAction.run, reload, target]);

  const missingText = missing
    ? tr("Your other calendar does not answer: ") + (missing.includes("CALDAV_") ? tr("Its password is missing on this computer. Connect it again under “Connect and share”.") : missing)
    : "";
  const currentRangeLoaded = loadedRangeKey === range.key;
  const showLoading = loading && !currentRangeLoaded;
  const showData = currentRangeLoaded && !loadError;
  const todayIso = iso(new Date());

  const navigate = (direction: -1 | 0 | 1) => {
    clearManualViewState();
    if (view === "week") {
      const day = direction === 0 ? new Date() : plusDays(monday, direction * 7);
      setMonday(weekStart(day));
      return;
    }
    setSelected("");
    setCursor(direction === 0 ? new Date() : new Date(cursor.getFullYear(), cursor.getMonth() + direction, 1));
  };

  const pickView = (next: "week" | "month") => {
    if (view === next) return;
    setView(next);
    setSelected("");
    clearManualViewState();
  };

  const toolbar = boot === "ready" && page === "calendar" ? (
    <>
      <span className="min-w-0 flex-1 basis-full break-words text-[12px] text-ink-primary md:basis-auto" data-testid="calendar-range">{range.title}</span>
      <button type="button" aria-label={tr("Previous week")} className={surfaceIconBtnClass} onClick={() => navigate(-1)} data-testid="calendar-prev">
        <ChevronLeft aria-hidden="true" size={14} />
      </button>
      <button type="button" className={surfaceBtnClass} onClick={() => navigate(0)} data-testid="calendar-today">{tr("Today")}</button>
      <button type="button" aria-label={tr("Next week")} className={surfaceIconBtnClass} onClick={() => navigate(1)} data-testid="calendar-next">
        <ChevronRight aria-hidden="true" size={14} />
      </button>
      <div className="flex items-center gap-1" role="group" aria-label={tr("Calendar")}>
        <button type="button" aria-pressed={view === "week"} className={view === "week" ? `${surfaceBtnClass} !border-strong !bg-hover !text-ink-primary` : surfaceBtnClass} onClick={() => pickView("week")} data-testid="calendar-week-view">{tr("Week")}</button>
        <button type="button" aria-pressed={view === "month"} className={view === "month" ? `${surfaceBtnClass} !border-strong !bg-hover !text-ink-primary` : surfaceBtnClass} onClick={() => pickView("month")} data-testid="calendar-month-view">{tr("Month")}</button>
      </div>
      <button type="button" className={surfaceBtnPrimaryClass} aria-label={tr("New event")} onClick={() => setNewOpen(true)} data-testid="calendar-new-event">
        <Plus aria-hidden="true" size={13} />
        <span className="max-md:hidden">{tr("New event")}</span>
      </button>
    </>
  ) : undefined;

  const eventForm = newOpen ? (
    <EventForm
      bridge={bridge}
      calendars={calendars}
      target={target}
      referenceMonday={monday}
      onTargetChange={setTarget}
      onCancel={() => setNewOpen(false)}
      onSaved={eventSaved}
    />
  ) : null;

  const bottomRow = (
    <div className="flex flex-wrap items-center gap-1.5">
      <button type="button" className={surfaceBtnClass} onClick={() => setPage("links")} data-testid="calendar-links">{tr("Connect and share")}</button>
      <ImportControl onPick={importFile} />
    </div>
  );

  const flashNote = flash ? (
    <p role={flash.error ? "alert" : "status"} className={`whitespace-pre-wrap break-words text-[11px] ${flash.error ? "text-danger" : "text-ink-secondary"}`}>{flash.text}</p>
  ) : null;

  const missingNote = missingText && showData ? <PluginError>{missingText}</PluginError> : null;

  const weekContent = () => {
    if (showLoading) return <p className="text-[11px] text-ink-secondary">{tr("Loading calendar…")}</p>;
    if (loadError) return <PluginError>{loadError}</PluginError>;
    if (!showData) return null;
    const groups = Array.from({ length: 7 }, (_, index) => {
      const day = plusDays(monday, index);
      return { day, key: iso(day), rows: rowsForDay(events, iso(day)) };
    }).filter((group) => group.rows.length);
    const heading = new Intl.DateTimeFormat(lang, { weekday: "long", day: "numeric", month: "long" });
    return (
      <>
        {missingNote}
        {groups.map((group) => (
          <section key={group.key} className="flex min-w-0 flex-col gap-2">
            <h2 className={`break-words text-[12px] font-semibold ${group.key === todayIso ? "text-ink-primary" : "text-ink-secondary"}`}>{heading.format(group.day)}</h2>
            <EventList rows={group.rows} day={group.key} openRows={openRows} onToggle={toggleRow} onDeleted={eventDeleted} bridge={bridge} />
          </section>
        ))}
        {!groups.length ? <p className="text-[11px] text-ink-secondary">{tr("No events this week.")}</p> : null}
      </>
    );
  };

  const monthContent = () => {
    if (showLoading) return <p className="text-[11px] text-ink-secondary">{tr("Loading calendar…")}</p>;
    if (loadError) return <PluginError>{loadError}</PluginError>;
    if (!showData) return null;
    const cells = monthCells(cursor);
    const weekday = new Intl.DateTimeFormat(lang, { weekday: "short" });
    const selectedInRange = Boolean(selected && selected >= iso(cells.start) && selected < iso(cells.end));
    return (
      <>
        {missingNote}
        <section className="flex min-w-0 flex-col gap-2" aria-label={tr("Month")}>
          <div className="grid grid-cols-7 gap-0 text-center text-[10px] uppercase tracking-[0.08em] text-ink-dim">
            {Array.from({ length: 7 }, (_, index) => <span key={index} className="px-1 py-1">{weekday.format(plusDays(cells.start, index))}</span>)}
          </div>
          <div className="grid min-w-0 grid-cols-7 overflow-hidden rounded-lg border border-subtle bg-surface/60" data-testid="calendar-month-grid">
            {cells.days.map((day) => {
              const key = iso(day);
              const rows = rowsForDay(events, key);
              const picked = key === selected;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={picked}
                  className={`flex min-h-14 min-w-0 flex-col items-stretch border-l border-t border-subtle p-1 text-left hover:bg-hover md:min-h-28 md:p-1.5 ${picked ? "bg-hover" : ""}`}
                  onClick={() => setSelected(key)}
                  data-testid={`calendar-day-${key}`}
                >
                  <span className={`inline-flex h-5 w-5 items-center justify-center self-start rounded-full text-[10px] ${key === todayIso ? "bg-accent text-accent-ink" : day.getMonth() !== cursor.getMonth() ? "text-ink-dim" : "text-ink-secondary"}`}>{day.getDate()}</span>
                  <span className="mt-1 flex items-center gap-0.5 md:hidden" aria-hidden="true">
                    {rows.slice(0, 3).map((event, index) => <span key={`${event.href || event.dtstart_local || "event"}:${index}`} className="h-1 w-1 rounded-full bg-accent" />)}
                  </span>
                  <span className="mt-1 hidden min-w-0 flex-col gap-0.5 md:flex">
                    {rows.slice(0, 4).map((event, index) => (
                      <span key={`${event.href || event.dtstart_local || "event"}:${index}`} className="flex min-w-0 items-center gap-1 rounded border border-subtle px-1 py-0.5 text-[9px] text-ink-secondary">
                        {event.all_day ? null : <time className="shrink-0 text-ink-dim">{(event.dtstart_local || "").slice(0, 10) === key ? (event.dtstart_local || "").slice(11, 16) : "…"}</time>}
                        <span className="min-w-0 flex-1 truncate">{event.summary || "–"}</span>
                      </span>
                    ))}
                    {rows.length > 4 ? <span className="rounded border border-subtle px-1 py-0.5 text-[9px] text-ink-dim">{`+${rows.length - 4}`}</span> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
        {selectedInRange ? (
          <DayDetail
            key={selected}
            day={selected}
            events={events}
            bridge={bridge}
            calendars={calendars}
            target={target}
            referenceMonday={monday}
            openRows={openRows}
            onToggle={toggleRow}
            onTargetChange={setTarget}
            onDeleted={eventDeleted}
            onSaved={eventSaved}
          />
        ) : !events.length ? (
          <p className="text-[11px] text-ink-secondary">{tr("No events this month.")}</p>
        ) : null}
      </>
    );
  };

  return (
    <SurfaceShell title={tr("Calendar")} hideTitle toolbar={toolbar} ariaLabel={tr("Calendar")}>
      <div ref={host} className="flex min-w-0 flex-col gap-4">
        {boot === "loading" ? <p className="text-[11px] text-ink-secondary">{tr("Loading calendar…")}</p> : null}
        {boot === "error" ? <PluginError>{bootError}</PluginError> : null}
        {boot === "ready" && page === "links" ? (
          <CalendarLinks
            bridge={bridge}
            state={connection}
            onBack={() => {
              setPage("calendar");
              reload();
            }}
            onOutsideChange={outsideChanged}
            onConnectionChange={connectionChanged}
            onConnect={connect}
          />
        ) : null}
        {boot === "ready" && page === "calendar" ? (
          <>
            {flashNote}
            {eventForm}
            {view === "week" ? weekContent() : monthContent()}
            {bottomRow}
          </>
        ) : null}
      </div>
    </SurfaceShell>
  );
}
