import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeNotificationItem, unreadNotificationCount } from "./notifications.ts";

test("what waits under Needs you is not counted a second time as activity", () => {
  const rows = [
    { id: "a", type: "failure", title: "broke off", dedupe_key: "waiting:s1:2026-12-30T05:04:59Z" },
    { id: "b", type: "approval", title: "may I" },
    { id: "c", type: "failure", title: "a job failed", dedupe_key: "job:1" },
    { id: "d", type: "message", title: "done", read: true },
  ];
  const items = rows.map((row) => normalizeNotificationItem({ ts: 1, created_at: "2026-12-30T05:00:00Z", severity: "high", ...row })!);
  assert.equal(unreadNotificationCount(items), 1);
});
