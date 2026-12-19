import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import PluginHome from "./plugins/pluginHome.tsx";
import PluginCanvas, { arrangeCard, pinCard, pinsAsCanvasCards, unpinCard, EMPTY_BOARD } from "./plugins/pluginCanvas.tsx";
import PluginSheet, { appendRow, cellRef, parseCellRef, writeCell } from "./plugins/pluginSheet.tsx";
import PluginBooks, { formatProgress, makeProgressEvent, searchInside } from "./plugins/pluginBooks.tsx";
import PluginAudioBooth, { clampTrim, formatMs, trimDuration } from "./plugins/pluginAudioBooth.tsx";
import PluginStudio, { resolvePanel, STUDIO_CAPABILITIES } from "./plugins/pluginStudio.tsx";
import PluginIssuesBoard, { filterByStatus, groupByStatus } from "./plugins/pluginIssuesBoard.tsx";
import {
  frameSpecFor,
  PROGRESS_STATES,
  reduceProgress,
  transitionProgress,
} from "./activity/progressMachine.ts";

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function q<T extends Element = Element>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function qa(selector: string): Element[] {
  return Array.from(document.querySelectorAll(selector));
}

// -- #304 PluginHome ----------------------------------------------------------

describe("PluginHome", () => {
  const digest = {
    workspace: "klanker",
    sessions: [
      { session: "s1", title: "Fix the bug", lastActivity: 1000, busy: true },
      { session: "s2", title: "Write docs", lastActivity: 500 },
    ],
    triggers: [{ name: "morning brief", dueAt: 2000, cadence: "daily" }],
    ambient: { state: "quiet", detail: "host online" },
    quickLinks: [
      { id: "new", label: "New chat", target: "chat:new" },
      { id: "settings", label: "Settings", target: "settings" },
    ],
  };

  it("renders sessions, triggers, ambient, quick links", async () => {
    const { unmount } = await renderInDom(<PluginHome digest={digest} now={1500} />);
    assert.equal(qa("[data-session]").length, 2);
    assert.match(q('[data-testid="home-triggers"]')?.textContent ?? "", /morning brief/);
    assert.match(q('[data-testid="home-ambient"]')?.textContent ?? "", /quiet/);
    assert.equal(qa("[data-quicklink]").length, 2);
    unmount();
  });

  it("session click fires callback", async () => {
    const opened: string[] = [];
    const { unmount } = await renderInDom(<PluginHome digest={digest} onOpenSession={(s) => opened.push(s)} />);
    await act(async () => {
      q<HTMLButtonElement>("[data-session=s1]")?.click();
    });
    assert.deepEqual(opened, ["s1"]);
    unmount();
  });

  it("quick link click fires target", async () => {
    const targets: string[] = [];
    const { unmount } = await renderInDom(<PluginHome digest={digest} onQuickLink={(t) => targets.push(t)} />);
    await act(async () => {
      q<HTMLButtonElement>("[data-quicklink=settings]")?.click();
    });
    assert.deepEqual(targets, ["settings"]);
    unmount();
  });
});

// -- #305 PluginCanvas ---------------------------------------------------------

describe("PluginCanvas", () => {
  const pin = { pin_id: "p1", kind: "note" as const, ref: "notes/todo.md", title: "Todo", x: 30, y: 40 };

  it("pin/unpin/arrange are pure", () => {
    const withPin = pinCard(EMPTY_BOARD, pin);
    assert.equal(withPin.pins.length, 1);
    assert.equal(EMPTY_BOARD.pins.length, 0); // never mutated
    const moved = arrangeCard(withPin, "p1", 99, 88);
    assert.equal(moved.pins[0].x, 99);
    const removed = unpinCard(withPin, "p1");
    assert.equal(removed.pins.length, 0);
    // duplicate pin id is idempotent
    assert.equal(pinCard(withPin, pin).pins.length, 1);
  });

  it("interop: pinsAsCanvasCards projects into jetsCanvas shape", () => {
    const state = pinCard(EMPTY_BOARD, pin);
    const cards = pinsAsCanvasCards(state);
    assert.equal(cards[0].card_id, "p1");
    assert.equal(cards[0].kind, "note");
    assert.equal(cards[0].x, 30);
  });

  it("renders pins absolutely positioned", async () => {
    const board = pinCard(EMPTY_BOARD, pin);
    const { unmount } = await renderInDom(<PluginCanvas board={board} />);
    const el = q<HTMLElement>("[data-pin-id=p1]");
    assert.ok(el);
    assert.equal(el.style.left, "30px");
    assert.equal(el.style.top, "40px");
    unmount();
  });

  it("unpin button removes the card", async () => {
    const changes: number[] = [];
    const board = pinCard(EMPTY_BOARD, pin);
    const { unmount } = await renderInDom(<PluginCanvas board={board} onChange={(b) => changes.push(b.pins.length)} />);
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="pin-unpin-p1"]')?.click();
    });
    assert.deepEqual(changes, [0]);
    unmount();
  });
});

// -- #306 PluginSheet ------------------------------------------------------------

describe("PluginSheet", () => {
  const sheet = { name: "budget", columns: ["item", "cost"], rows: [["pen", "2"], ["book", "12"]] };

  it("A1 cell refs round-trip", () => {
    assert.equal(cellRef(0, 0), "A1");
    assert.equal(cellRef(2, 1), "B3");
    assert.deepEqual(parseCellRef("B3"), { row: 2, col: 1 });
    assert.equal(parseCellRef("nope"), null);
  });

  it("writeCell is pure and expands the grid", () => {
    const next = writeCell(sheet, 5, 0, "new");
    assert.equal(sheet.rows.length, 2); // original untouched
    assert.equal(next.rows.length, 6);
    assert.equal(next.rows[5][0], "new");
  });

  it("appendRow emits trigger:sheet.row.added semantics", () => {
    const next = appendRow(sheet);
    assert.equal(next.rows.length, 3);
    assert.deepEqual(next.rows[2], ["", ""]);
  });

  it("renders the grid and edit commits fire sheet.cell.write", async () => {
    const writes: Array<[number, number, string]> = [];
    const { unmount } = await renderInDom(
      <PluginSheet sheet={sheet} onCellWrite={(r, c, v) => writes.push([r, c, v])} />
    );
    assert.ok(q("[data-cell=A1]"));
    await act(async () => {
      q<HTMLElement>("[data-cell=B2]")?.click();
    });
    const editor = q<HTMLInputElement>('[data-testid="sheet-cell-editor"]');
    assert.ok(editor);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(editor, "99");
      editor!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      editor!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.deepEqual(writes, [[1, 1, "99"]]);
    unmount();
  });

  it("add-row button fires onRowAdded", async () => {
    const added: number[] = [];
    const { unmount } = await renderInDom(<PluginSheet sheet={sheet} onRowAdded={(i) => added.push(i)} />);
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="sheet-add-row"]')?.click();
    });
    assert.deepEqual(added, [2]);
    unmount();
  });
});

// -- #307 PluginBooks ------------------------------------------------------------

describe("PluginBooks", () => {
  const books = [
    { book_id: "b1", title: "Deep Work", author: "Cal Newport", format: "epub" as const, blob_digest: "sha:x", progress: 0.4, total_units: 10 },
    { book_id: "b2", title: "Papers", format: "pdf" as const, blob_digest: "sha:y", progress: 0 },
  ];

  it("library renders progress bars", async () => {
    const { unmount } = await renderInDom(<PluginBooks books={books} />);
    assert.equal(qa("[data-book]").length, 2);
    assert.match(q("[data-book=b1]")?.textContent ?? "", /40%/);
    unmount();
  });

  it("progress event carries trigger:book.progress shape", () => {
    const ev = makeProgressEvent(books[0], 5, 10);
    assert.equal(ev.trigger, "book.progress");
    assert.equal(ev.progress, 0.5);
    assert.equal(formatProgress(0.5), "50%");
  });

  it("search-inside finds excerpts", () => {
    const hits = searchInside(["nothing here", "the quick brown fox", "quick again"], "quick");
    assert.equal(hits.length, 2);
    assert.match(hits[0].excerpt, /quick/);
    assert.deepEqual(searchInside(["abc"], ""), []);
  });

  it("reader shows chapters and mark-progress fires", async () => {
    const events: number[] = [];
    const { unmount } = await renderInDom(
      <PluginBooks
        books={books}
        activeBook="b1"
        chapters={["chapter one text", "chapter two text"]}
        currentUnit={3}
        onProgress={(ev) => events.push(ev.unit)}
      />
    );
    assert.ok(q('[data-testid="plugin-books-reader"]'));
    assert.match(q('[data-testid="book-content"]')?.textContent ?? "", /chapter one text/);
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="book-mark-progress"]')?.click();
    });
    assert.deepEqual(events, [4]);
    unmount();
  });
});

// -- #308 PluginAudioBooth ---------------------------------------------------------

describe("PluginAudioBooth", () => {
  const clips = [
    { clip_id: "c1", name: "voice memo", duration_ms: 65000 },
    { clip_id: "c2", name: "interview", duration_ms: 120000 },
  ];

  it("clampTrim never exceeds duration and keeps in<=out", () => {
    assert.deepEqual(clampTrim({ in_ms: -5, out_ms: 999999 }, 1000), { in_ms: 0, out_ms: 1000 });
    assert.deepEqual(clampTrim({ in_ms: 800, out_ms: 200 }, 1000), { in_ms: 800, out_ms: 800 });
    assert.equal(trimDuration({ in_ms: 100, out_ms: 400 }), 300);
    assert.equal(formatMs(65000), "01:05");
  });

  it("renders clips and timeline markers", async () => {
    const { unmount } = await renderInDom(<PluginAudioBooth clips={clips} activeClip="c1" />);
    assert.equal(qa("[data-clip]").length, 2);
    assert.ok(q('[data-testid="trim-in"]'));
    assert.ok(q('[data-testid="trim-out"]'));
    assert.match(q('[data-testid="trim-duration"]')?.textContent ?? "", /01:05/);
    unmount();
  });

  it("export fires with clip id and markers", async () => {
    const exports_: Array<[string, number, number]> = [];
    const { unmount } = await renderInDom(
      <PluginAudioBooth clips={clips} activeClip="c1" onExport={(id, m) => exports_.push([id, m.in_ms, m.out_ms])} />
    );
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="booth-export"]')?.click();
    });
    assert.deepEqual(exports_, [["c1", 0, 65000]]);
    unmount();
  });

  it("record/stop buttons switch with recording state", async () => {
    const { unmount } = await renderInDom(<PluginAudioBooth clips={[]} recording={true} />);
    assert.ok(q('[data-testid="booth-stop"]'));
    assert.equal(q('[data-testid="booth-record"]'), null);
    unmount();
  });
});

// -- #309 PluginStudio --------------------------------------------------------------

describe("PluginStudio", () => {
  const allBound = {
    panels: {
      image: { capability: "media.gen.image", bound: true, engine: "eureka" },
      video: { capability: "media.gen.video", bound: true, engine: "eureka" },
      "3d": { capability: "media.gen.3d", bound: true, engine: "eureka" },
      audio: { capability: "media.gen.audio", bound: true, engine: "eureka" },
    },
  };

  it("renders 4 panels with capability names", async () => {
    const { unmount } = await renderInDom(<PluginStudio state={allBound} />);
    assert.equal(qa("[data-panel]").length, 4);
    assert.deepEqual(Object.keys(STUDIO_CAPABILITIES), ["image", "video", "3d", "audio"]);
    unmount();
  });

  it("unbound capability shows honest missing_capability guidance — no prompt box", async () => {
    const unbound = {
      panels: {
        ...allBound.panels,
        video: { capability: "media.gen.video", bound: false, install_hint: "agents-compute resolve media.gen.video" },
      },
    };
    const { unmount } = await renderInDom(<PluginStudio state={unbound} />);
    const missing = q('[data-testid="missing-media.gen.video"]');
    assert.ok(missing);
    assert.match(missing.textContent ?? "", /missing_capability/);
    assert.match(missing.textContent ?? "", /agents-compute/);
    // never a silent fallback — no prompt input for the unbound panel
    assert.equal(q('[data-testid="prompt-video"]'), null);
    // bound panels still render prompts
    assert.ok(q('[data-testid="prompt-image"]'));
    unmount();
  });

  it("resolvePanel is honest for entirely unbound state", () => {
    const empty = { panels: {} as never };
    const binding = resolvePanel(empty, "image");
    assert.equal(binding.bound, false);
    assert.equal(binding.capability, "media.gen.image");
  });

  it("generate fires for bound panels", async () => {
    const gens: Array<[string, string]> = [];
    const { unmount } = await renderInDom(<PluginStudio state={allBound} onGenerate={(k, p) => gens.push([k, p])} />);
    const input = q<HTMLInputElement>('[data-testid="prompt-image"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "a cat");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="generate-image"]')?.click();
    });
    assert.deepEqual(gens, [["image", "a cat"]]);
    unmount();
  });
});

// -- #310 PluginIssuesBoard ------------------------------------------------------------

describe("PluginIssuesBoard", () => {
  const issues = [
    { issue_id: "i1", title: "Fix login", status: "open", labels: ["bug"] },
    { issue_id: "i2", title: "Add export", status: "claimed" },
    { issue_id: "i3", title: "Docs pass", status: "landed" },
  ];

  it("filterByStatus and groupByStatus are correct", () => {
    assert.equal(filterByStatus(issues, "open").length, 1);
    assert.equal(filterByStatus(issues, null).length, 3);
    assert.deepEqual(Object.keys(groupByStatus(issues)).sort(), ["claimed", "landed", "open"]);
  });

  it("renders issues and status filter pills", async () => {
    const { unmount } = await renderInDom(<PluginIssuesBoard issues={issues} />);
    assert.equal(qa("[data-issue]").length, 3);
    assert.ok(q('[data-filter="open"]'));
    unmount();
  });

  it("status filter narrows the list", async () => {
    const { unmount } = await renderInDom(<PluginIssuesBoard issues={issues} />);
    await act(async () => {
      q<HTMLButtonElement>('[data-filter="open"]')?.click();
    });
    assert.equal(qa("[data-issue]").length, 1);
    assert.ok(q("[data-issue=i1]"));
    unmount();
  });

  it("move callback fires with target status", async () => {
    const moves: Array<[string, string]> = [];
    const { unmount } = await renderInDom(<PluginIssuesBoard issues={issues} onMove={(id, s) => moves.push([id, s])} />);
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="move-i1-claimed"]')?.click();
    });
    assert.deepEqual(moves, [["i1", "claimed"]]);
    unmount();
  });

  it("quick comment round-trips through the form", async () => {
    const comments: Array<[string, string]> = [];
    const { unmount } = await renderInDom(<PluginIssuesBoard issues={issues} onComment={(id, b) => comments.push([id, b])} />);
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="comment-toggle-i2"]')?.click();
    });
    const input = q<HTMLInputElement>('[data-testid="comment-input-i2"]');
    assert.ok(input);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "looks good");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input!.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(comments, [["i2", "looks good"]]);
    unmount();
  });
});

// -- #177 progressMachine --------------------------------------------------------------

describe("progressMachine", () => {
  it("canonical turn lifecycle", () => {
    assert.equal(transitionProgress("idle", "turn-start"), "thinking");
    assert.equal(transitionProgress("thinking", "tool-start"), "tool-running");
    assert.equal(transitionProgress("tool-running", "tool-end"), "thinking");
    assert.equal(transitionProgress("thinking", "delta"), "streaming");
    assert.equal(transitionProgress("streaming", "finish"), "done");
    assert.equal(transitionProgress("done", "reset"), "idle");
  });

  it("approval interlude returns to thinking", () => {
    assert.equal(transitionProgress("tool-running", "approval-requested"), "waiting-approval");
    assert.equal(transitionProgress("waiting-approval", "approval-resolved"), "thinking");
  });

  it("error from busy states, recovery via reset or restart", () => {
    assert.equal(transitionProgress("streaming", "fail"), "error");
    assert.equal(transitionProgress("error", "reset"), "idle");
    assert.equal(transitionProgress("error", "turn-start"), "thinking");
  });

  it("invalid transitions are dropped — never contradictory", () => {
    assert.equal(transitionProgress("idle", "finish"), "idle");
    assert.equal(transitionProgress("idle", "delta"), "idle");
    assert.equal(transitionProgress("done", "delta"), "done");
    assert.equal(transitionProgress("waiting-approval", "delta"), "waiting-approval");
  });

  it("reduceProgress folds an event stream", () => {
    assert.equal(
      reduceProgress(["turn-start", "tool-start", "tool-end", "delta", "finish"]),
      "done",
    );
  });

  it("every state has a frame spec", () => {
    for (const state of PROGRESS_STATES) {
      const spec = frameSpecFor(state);
      assert.ok(spec.sprite.startsWith("progress/"));
      assert.ok(spec.frames[1] > spec.frames[0]);
      assert.ok(spec.speed > 0);
    }
    // terminal states hold, busy states loop
    assert.equal(frameSpecFor("done").loop, false);
    assert.equal(frameSpecFor("error").loop, false);
    assert.equal(frameSpecFor("thinking").loop, true);
    assert.equal(frameSpecFor("streaming").loop, true);
  });
});
