import "../../testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { PluginBridge } from "../bridge";
import CalendarPanel from "./CalendarPanel.tsx";
import { hours, iso, monthCells, onDay, plusDays, weekStart, type CalendarEvent } from "./calendarDates.ts";

type Params = Record<string, unknown>;
type Handler = (params: Params) => unknown | Promise<unknown>;
type Call = { name: string; params: Params };

function envelope(value: unknown) {
  return { output: { isError: false, content: [{ text: JSON.stringify(value ?? {}) }] } };
}

function fakeBridge(handlers: Partial<Record<string, Handler>> = {}) {
  const calls: Call[] = [];
  const bridge = {
    capability: {
      invoke: async (capabilityId: string, params: Params) => {
        const name = capabilityId.replace("calendar.window.", "");
        calls.push({ name, params });
        const handler = handlers[name] || (() => ({}));
        return envelope(await handler(params));
      },
    },
  } as unknown as PluginBridge;
  return { bridge, calls };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
});

async function settle() {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

async function mount(bridge: PluginBridge) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<CalendarPanel bridge={bridge} workspaceId="w" pluginId="calendar" />);
  });
  await settle();
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const click = async (testId: string) => {
    await act(async () => {
      host.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.click();
    });
    await settle();
  };
  return { host, click };
}

function setValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonByText(host: HTMLElement, text: string): HTMLButtonElement {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
  assert.ok(button, `button ${text} exists`);
  return button as HTMLButtonElement;
}

test("calendar date helpers cover week, month, all-day ends, and events over midnight", () => {
  assert.equal(iso(new Date(2026, 0, 7)), "2026-01-07");
  assert.equal(iso(plusDays(new Date(2026, 0, 5), 2)), "2026-01-07");
  assert.equal(iso(weekStart(new Date(2026, 0, 7))), "2026-01-05");

  const january = monthCells(new Date(2026, 0, 15));
  assert.equal(iso(january.start), "2025-12-29");
  assert.equal(iso(january.end), "2026-02-02");
  assert.equal(january.days.length, 35);

  const allDay = { dtstart_local: "2026-01-05", dtend_local: "2026-01-07", all_day: true };
  assert.equal(onDay(allDay, "2026-01-05"), true);
  assert.equal(onDay(allDay, "2026-01-06"), true);
  assert.equal(onDay(allDay, "2026-01-07"), false);
  const oneDay = { dtstart_local: "2026-01-08", dtend_local: "2026-01-08", all_day: true };
  assert.equal(onDay(oneDay, "2026-01-08"), true);
  assert.equal(onDay(oneDay, "2026-01-09"), false);

  const overMidnight = { dtstart_local: "2026-01-05T23:30:00+01:00", dtend_local: "2026-01-06T01:00:00+01:00" };
  assert.equal(onDay(overMidnight, "2026-01-05"), true);
  assert.equal(onDay(overMidnight, "2026-01-06"), true);
  assert.equal(onDay(overMidnight, "2026-01-07"), false);
  assert.equal(hours(overMidnight, "2026-01-05", "All day"), "23:30–…");
  assert.equal(hours(overMidnight, "2026-01-06", "All day"), "…–01:00");
  assert.equal(hours({ dtstart_local: "2026-01-05", all_day: true }, "2026-01-05", "All day"), "All day");
});

test("add sends the calendar.add params with the host timezone", async () => {
  const { bridge, calls } = fakeBridge({
    connected: () => ({}),
    list: () => ({ events: [] }),
    calendars: () => [{ href: "/cal/home", displayname: "Home" }],
    add: () => ({}),
  });
  const page = await mount(bridge);
  await page.click("calendar-new-event");
  const form = page.host.querySelector<HTMLFormElement>('[data-testid="calendar-event-form"]');
  assert.ok(form);
  setValue(form.querySelector<HTMLInputElement>('input[name="title"]')!, "Dentist");
  setValue(form.querySelector<HTMLInputElement>('input[name="day"]')!, "2026-02-10");
  setValue(form.querySelector<HTMLInputElement>('input[name="from"]')!, "10:15");
  setValue(form.querySelector<HTMLInputElement>('input[name="to"]')!, "11:45");
  setValue(form.querySelector<HTMLInputElement>('input[name="place"]')!, "Clinic");
  await act(async () => {
    form.querySelector<HTMLButtonElement>('[data-testid="calendar-save-event"]')?.click();
  });
  await settle();
  const add = calls.find((call) => call.name === "add");
  assert.deepEqual(add?.params, {
    summary: "Dentist",
    dtstart: "2026-02-10T10:15:00",
    dtend: "2026-02-10T11:45:00",
    all_day: false,
    location: "Clinic",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    repeat: "",
    calendar: "",
  });
});

test("an end before the start is refused before the tool call", async () => {
  const { bridge, calls } = fakeBridge({
    connected: () => ({}),
    list: () => ({ events: [] }),
    calendars: () => [],
  });
  const page = await mount(bridge);
  await page.click("calendar-new-event");
  const form = page.host.querySelector<HTMLFormElement>('[data-testid="calendar-event-form"]')!;
  setValue(form.querySelector<HTMLInputElement>('input[name="title"]')!, "Broken");
  setValue(form.querySelector<HTMLInputElement>('input[name="day"]')!, "2026-02-10");
  setValue(form.querySelector<HTMLInputElement>('input[name="from"]')!, "11:00");
  setValue(form.querySelector<HTMLInputElement>('input[name="to"]')!, "10:00");
  await act(async () => {
    form.querySelector<HTMLButtonElement>('[data-testid="calendar-save-event"]')?.click();
  });
  await settle();
  assert.equal(calls.some((call) => call.name === "add"), false);
  assert.ok((page.host.textContent || "").includes("The end must be after the start."));
});

test("delete calls the tool only after the second press", async () => {
  const event: CalendarEvent = {
    href: "/events/1",
    etag: "e1",
    summary: "Exam",
    dtstart_local: "2026-01-05T10:00:00+01:00",
    dtend_local: "2026-01-05T11:00:00+01:00",
  };
  const monday = iso(weekStart(new Date()));
  const visible = { ...event, dtstart_local: `${monday}T10:00:00`, dtend_local: `${monday}T11:00:00` };
  const { bridge, calls } = fakeBridge({
    connected: () => ({}),
    list: () => ({ events: [visible] }),
    calendars: () => [],
    delete: () => ({}),
  });
  const page = await mount(bridge);
  const summary = [...page.host.querySelectorAll("summary")].find((node) => node.textContent?.includes("Exam"));
  assert.ok(summary);
  await act(async () => {
    summary.click();
  });
  await settle();
  await act(async () => {
    buttonByText(page.host, "Delete").click();
  });
  await settle();
  assert.equal(calls.some((call) => call.name === "delete"), false);
  await act(async () => {
    buttonByText(page.host, "Really delete?").click();
  });
  await settle();
  assert.deepEqual(calls.find((call) => call.name === "delete")?.params, { href: "/events/1", etag: "e1" });
});

test("a late answer for an older range is ignored", async () => {
  type Deferred = { params: Params; resolve: (value: unknown) => void };
  const waiting: Deferred[] = [];
  const { bridge } = fakeBridge({
    connected: () => ({}),
    list: (params) => new Promise((resolve) => waiting.push({ params, resolve })),
    calendars: () => [],
  });
  const page = await mount(bridge);
  assert.equal(waiting.length, 1);
  await page.click("calendar-next");
  assert.equal(waiting.length, 2);

  const newer: CalendarEvent = { summary: "New range event", dtstart_local: `${String(waiting[1].params.start)}T10:00:00` };
  const older: CalendarEvent = { summary: "Old range event", dtstart_local: `${String(waiting[0].params.start)}T10:00:00` };
  waiting[1].resolve({ events: [newer] });
  await settle();
  assert.ok((page.host.textContent || "").includes("New range event"));

  waiting[0].resolve({ events: [older] });
  await settle();
  const text = page.host.textContent || "";
  assert.ok(text.includes("New range event"));
  assert.equal(text.includes("Old range event"), false);
});

test("visibility reload keeps an open row open and an open form suppresses it", async () => {
  const monday = iso(weekStart(new Date()));
  const event: CalendarEvent = {
    href: "/events/open",
    etag: "e1",
    summary: "Open me",
    dtstart_local: `${monday}T10:00:00`,
    dtend_local: `${monday}T11:00:00`,
  };
  const { bridge, calls } = fakeBridge({
    connected: () => ({}),
    list: () => ({ events: [event] }),
    calendars: () => [],
  });
  const page = await mount(bridge);
  const summary = [...page.host.querySelectorAll("summary")].find((node) => node.textContent?.includes("Open me"));
  assert.ok(summary);
  await act(async () => {
    summary.click();
  });
  await settle();
  const before = calls.filter((call) => call.name === "list").length;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await settle();
  assert.equal(calls.filter((call) => call.name === "list").length, before + 1);
  const row = page.host.querySelector<HTMLDetailsElement>('details[data-href="/events/open"]');
  assert.equal(row?.open, true);

  await page.click("calendar-new-event");
  const withForm = calls.filter((call) => call.name === "list").length;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await settle();
  assert.equal(calls.filter((call) => call.name === "list").length, withForm);
});

test("month view asks for its whole grid and tapping a day shows its events", async () => {
  const today = iso(new Date());
  const event: CalendarEvent = {
    href: "/events/month",
    etag: "e1",
    summary: "Month event",
    dtstart_local: `${today}T09:00:00`,
    dtend_local: `${today}T10:00:00`,
  };
  const { bridge, calls } = fakeBridge({
    connected: () => ({}),
    list: () => ({ events: [event] }),
    calendars: () => [],
  });
  const page = await mount(bridge);
  await page.click("calendar-month-view");
  const grid = monthCells(new Date());
  const monthCall = calls.filter((call) => call.name === "list").at(-1);
  assert.equal(monthCall?.params.start, iso(grid.start));
  assert.equal(monthCall?.params.end, iso(grid.end));
  assert.ok(page.host.querySelector('[data-testid="calendar-month-grid"]'));
  await page.click(`calendar-day-${today}`);
  const detail = page.host.querySelector('[data-testid="calendar-day-detail"]');
  assert.ok(detail);
  assert.ok((detail.textContent || "").includes("Month event"));
});

test("connect and share sends the CalDAV connection params", async () => {
  let connected: Record<string, unknown> = { connected: false, outside: {} };
  const { bridge, calls } = fakeBridge({
    connected: () => connected,
    connect: () => {
      connected = { connected: true, outside: {} };
      return {};
    },
    list: () => ({ events: [] }),
    calendars: () => [],
  });
  const page = await mount(bridge);
  await page.click("calendar-links");
  assert.ok((page.host.textContent || "").includes("Connect and share"));
  const form = [...page.host.querySelectorAll("form")].find((node) => node.querySelector('input[name="url"]'));
  assert.ok(form);
  setValue(form.querySelector<HTMLInputElement>('input[name="url"]')!, "https://calendar.example.org/cal/");
  setValue(form.querySelector<HTMLInputElement>('input[name="user"]')!, "erika");
  setValue(form.querySelector<HTMLInputElement>('input[name="password"]')!, "secret");
  await act(async () => {
    buttonByText(page.host, "Connect calendar").click();
  });
  await settle();
  assert.deepEqual(calls.find((call) => call.name === "connect")?.params, {
    url: "https://calendar.example.org/cal/",
    username: "erika",
    password: "secret",
  });
});
