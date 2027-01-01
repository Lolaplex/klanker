import "./testing/domSetup.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { installMobileKeyboardTapGuard } from "./mobileKeyboardTap.ts";

test("synthesizes click on any button when touch tap is swallowed while input is focused", async () => {
  const cleanup = installMobileKeyboardTapGuard(document);
  try {
    document.body.innerHTML = `<textarea id="in"></textarea><button id="model-btn" type="button">Models</button>`;
    const textarea = document.getElementById("in") as HTMLTextAreaElement;
    const btn = document.getElementById("model-btn") as HTMLButtonElement;
    let clicks = 0;
    btn.addEventListener("click", () => { clicks += 1; });

    textarea.focus();
    const down = new Event("pointerdown", { bubbles: true }) as PointerEvent;
    Object.defineProperties(down, {
      pointerType: { value: "touch" },
      isPrimary: { value: true },
      pointerId: { value: 7 },
      clientX: { value: 100 },
      clientY: { value: 200 },
    });
    btn.dispatchEvent(down);

    // Simulate iOS keyboard collapse blurring textarea before pointerup and swallowing native click
    textarea.blur();
    const up = new Event("pointerup", { bubbles: true }) as PointerEvent;
    Object.defineProperties(up, {
      pointerType: { value: "touch" },
      isPrimary: { value: true },
      pointerId: { value: 7 },
      clientX: { value: 103 },
      clientY: { value: 204 },
    });
    btn.dispatchEvent(up);

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(clicks, 1);
  } finally {
    cleanup();
    document.body.innerHTML = "";
  }
});

test("does not double-fire when native click succeeds", async () => {
  const cleanup = installMobileKeyboardTapGuard(document);
  try {
    document.body.innerHTML = `<textarea id="in"></textarea><button id="btn" type="button">Open</button>`;
    const textarea = document.getElementById("in") as HTMLTextAreaElement;
    const btn = document.getElementById("btn") as HTMLButtonElement;
    let clicks = 0;
    btn.addEventListener("click", () => { clicks += 1; });

    textarea.focus();
    const down = new Event("pointerdown", { bubbles: true }) as PointerEvent;
    Object.defineProperties(down, { pointerType: { value: "touch" }, isPrimary: { value: true }, pointerId: { value: 3 }, clientX: { value: 10 }, clientY: { value: 10 } });
    btn.dispatchEvent(down);
    const up = new Event("pointerup", { bubbles: true }) as PointerEvent;
    Object.defineProperties(up, { pointerType: { value: "touch" }, isPrimary: { value: true }, pointerId: { value: 3 }, clientX: { value: 10 }, clientY: { value: 10 } });
    btn.dispatchEvent(up);
    btn.click();

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(clicks, 1);
  } finally {
    cleanup();
    document.body.innerHTML = "";
  }
});
