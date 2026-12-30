import assert from "node:assert/strict";
import { test } from "node:test";
import { gridRows, orderCards, type OverviewCard } from "./overview.ts";

test("gridRows uses the approved desktop splits for rows of four", () => {
  assert.deepEqual(gridRows(1, 4), [1]);
  assert.deepEqual(gridRows(2, 4), [2]);
  assert.deepEqual(gridRows(3, 4), [3]);
  assert.deepEqual(gridRows(4, 4), [2, 2]);
  assert.deepEqual(gridRows(5, 4), [2, 3]);
  assert.deepEqual(gridRows(6, 4), [3, 3]);
  assert.deepEqual(gridRows(7, 4), [3, 4]);
  assert.deepEqual(gridRows(8, 4), [4, 4]);
  assert.deepEqual(gridRows(9, 4), [3, 3, 3]);
  assert.deepEqual(gridRows(10, 4), [3, 3, 4]);
  assert.deepEqual(gridRows(11, 4), [3, 4, 4]);
  assert.deepEqual(gridRows(12, 4), [4, 4, 4]);
});

test("gridRows balances other row widths with smaller rows first", () => {
  assert.deepEqual(gridRows(4, 3), [2, 2]);
  assert.deepEqual(gridRows(5, 3), [2, 3]);
  assert.deepEqual(gridRows(7, 3), [2, 2, 3]);
  assert.deepEqual(gridRows(3, 2), [1, 2]);
  assert.deepEqual(gridRows(5, 2), [1, 2, 2]);
  assert.deepEqual(gridRows(3, 1), [1, 1, 1]);
  assert.deepEqual(gridRows(0, 4), []);
});

function card(key: string, kind: OverviewCard["kind"]): OverviewCard {
  return { key, kind, title: key, at: "2026-12-30T10:00:00Z" } as OverviewCard;
}

test("orderCards puts waiting, fresh results, work, date, goal and later before seen results", () => {
  const cards = [
    card("seen-result", "result"),
    card("later", "later"),
    card("answer", "answer"),
    card("goal", "goal"),
    card("work", "work"),
    card("team", "team"),
    card("date", "date"),
    card("fresh-result", "result"),
    card("waiting", "waiting"),
    card("images", "images"),
  ];
  const seen = (row: OverviewCard) => row.key === "seen-result";
  assert.deepEqual(orderCards(cards, seen).map((row) => row.key), [
    "waiting",
    "answer",
    "fresh-result",
    "images",
    "work",
    "team",
    "date",
    "goal",
    "later",
    "seen-result",
  ]);
});

test("orderCards is stable inside one priority group", () => {
  const cards = [card("work-a", "work"), card("waiting-a", "waiting"), card("work-b", "work"), card("waiting-b", "waiting")];
  assert.deepEqual(orderCards(cards, () => false).map((row) => row.key), ["waiting-a", "waiting-b", "work-a", "work-b"]);
});
