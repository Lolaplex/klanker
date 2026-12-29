import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { copyText, copyTextSync } from "./lib/clipboard.ts";
import { CopyButton } from "./components/CopyButton.tsx";
import { ConnectDeviceModal } from "./components/ConnectDeviceModal.tsx";
import { WsInviteCard } from "./components/WsInviteCard.tsx";
import { clearSWRCache } from "./services/swrCache.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const publicInst = {
  id: "public",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "https://klanker.example.com" },
} as unknown as KlankerInstance;

const origClipboardDesc = Object.getOwnPropertyDescriptor(window.navigator, "clipboard");
const origSecureDesc = Object.getOwnPropertyDescriptor(window, "isSecureContext");
const origExecCommand = document.execCommand;
const origFetch = globalThis.fetch;

function restoreGlobals() {
  if (origClipboardDesc) Object.defineProperty(window.navigator, "clipboard", origClipboardDesc);
  else delete (window.navigator as unknown as Record<string, unknown>).clipboard;
  if (origSecureDesc) Object.defineProperty(window, "isSecureContext", origSecureDesc);
  else delete (window as unknown as Record<string, unknown>).isSecureContext;
  document.execCommand = origExecCommand;
  (globalThis as { fetch: unknown }).fetch = origFetch;
}

beforeEach(() => {
  clearSWRCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

afterEach(() => {
  restoreGlobals();
});

async function renderInDom(el: React.ReactElement): Promise<{ unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

const flush = async (ms = 35) => act(async () => new Promise((res) => setTimeout(res, ms)));

describe("browser clipboard copy", () => {
  it("falls back synchronously via execCommand on non-secure HTTP origins without navigator.clipboard", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(window.navigator, "clipboard", { value: undefined, configurable: true });

    const copied: string[] = [];
    document.execCommand = ((cmd: string) => {
      assert.equal(cmd, "copy");
      const area = document.querySelector("textarea");
      assert.ok(area, "temporary textarea not mounted");
      copied.push(area.value);
      return true;
    }) as typeof document.execCommand;

    const ok = await copyText("http://192.168.1.50:8787/#pair=ABCD-1234");
    assert.equal(ok, true);
    assert.deepEqual(copied, ["http://192.168.1.50:8787/#pair=ABCD-1234"]);
    assert.equal(document.querySelector("textarea"), null, "temporary textarea leaked");
  });

  it("mounts the fallback textarea inside an open [role=dialog] so focus traps do not block copying", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const btn = document.createElement("button");
    dialog.appendChild(btn);
    document.body.appendChild(dialog);
    btn.focus();

    let mountedInsideDialog = false;
    let copiedValue = "";
    document.execCommand = ((cmd: string) => {
      assert.equal(cmd, "copy");
      const area = dialog.querySelector("textarea");
      mountedInsideDialog = Boolean(area);
      copiedValue = area?.value || "";
      return Boolean(area);
    }) as typeof document.execCommand;

    const ok = copyTextSync("PAIR-CODE-99");
    assert.equal(ok, true);
    assert.equal(mountedInsideDialog, true, "textarea was mounted outside the active dialog");
    assert.equal(copiedValue, "PAIR-CODE-99");
  });

  it("falls back to execCommand when async navigator.clipboard.writeText rejects", async () => {
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: async () => { throw new Error("NotAllowedError"); } },
      configurable: true,
    });

    const copied: string[] = [];
    document.execCommand = (() => {
      const area = document.querySelector("textarea");
      if (area) copied.push(area.value);
      return true;
    }) as typeof document.execCommand;

    assert.equal(await copyText("fallback-text"), true);
    assert.deepEqual(copied, ["fallback-text"]);
  });

  it("ConnectDeviceModal copy code and copy link buttons work without navigator.clipboard", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(window.navigator, "clipboard", { value: undefined, configurable: true });

    const copied: string[] = [];
    document.execCommand = (() => {
      const area = document.querySelector("textarea");
      if (area) copied.push(area.value);
      return true;
    }) as typeof document.execCommand;

    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (url.includes("/v1/pair/create")) {
        return new Response(JSON.stringify({
          mode: "any",
          code: "WXYZ-5678",
          token: "tok-live",
          pair_url: "https://klanker.example.com/#kind=remote&pair=tok-live",
          expires_in: 60,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/v1/host")) {
        return new Response(JSON.stringify({ ok: true, host_id: "h1", host_label: "Server" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true, peers: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const r = await renderInDom(React.createElement(ConnectDeviceModal, { instance: publicInst, onClose: () => {} }));
    try {
      await flush(80);
      const codeBtn = document.querySelector('button[aria-label="copy code"]') as HTMLButtonElement | null;
      const linkBtn = document.querySelector('button[aria-label="copy link"]') as HTMLButtonElement | null;
      assert.ok(codeBtn, "copy code button missing");
      assert.ok(linkBtn, "copy link button missing");

      await act(async () => { codeBtn.click(); });
      await act(async () => { linkBtn.click(); });
      assert.deepEqual(copied, ["WXYZ-5678", "https://klanker.example.com/#kind=remote&pair=tok-live"]);
      assert.equal(codeBtn.getAttribute("data-copy-state"), "copied");
      assert.equal(linkBtn.getAttribute("data-copy-state"), "copied");
    } finally {
      r.unmount();
    }
  });

  it("WsInviteCard copy buttons and CopyButton report real state without faking success", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(window.navigator, "clipboard", { value: undefined, configurable: true });

    let allowCopy = false;
    const copied: string[] = [];
    document.execCommand = (() => {
      const area = document.querySelector("textarea");
      if (allowCopy && area) copied.push(area.value);
      return allowCopy;
    }) as typeof document.execCommand;

    const r = await renderInDom(React.createElement(CopyButton, { text: "hello", label: "Copy message" }));
    try {
      const btn = document.querySelector("button") as HTMLButtonElement;
      await act(async () => { btn.click(); });
      assert.equal(btn.getAttribute("aria-label"), "Copy failed", "failed copy must not pretend success");

      allowCopy = true;
      await act(async () => { btn.click(); });
      assert.equal(btn.getAttribute("aria-label"), "Copied");
      assert.deepEqual(copied, ["hello"]);
    } finally {
      r.unmount();
    }

    (globalThis as { fetch: unknown }).fetch = async () =>
      new Response(JSON.stringify({
        ok: true,
        code: "INV1-2345",
        pair_url: "https://klanker.example.com/#kind=ws&ws=alpha&pair=INV1-2345",
        expires_in: 300,
      }), { status: 200, headers: { "Content-Type": "application/json" } });

    copied.length = 0;
    allowCopy = true;
    const w = await renderInDom(React.createElement(WsInviteCard, { ws: "alpha" }));
    try {
      const inviteBtn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("invite")) as HTMLButtonElement | undefined;
      assert.ok(inviteBtn, "invite button missing");
      await act(async () => { inviteBtn.click(); });
      await flush(80);
      const copyCode = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "copy") as HTMLButtonElement | undefined;
      const copyLink = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "copy link") as HTMLButtonElement | undefined;
      assert.ok(copyCode && copyLink, "WsInviteCard copy buttons missing");
      await act(async () => { copyCode.click(); });
      await act(async () => { copyLink.click(); });
      assert.deepEqual(copied, ["INV1-2345", "https://klanker.example.com/#kind=ws&ws=alpha&pair=INV1-2345"]);
    } finally {
      w.unmount();
    }
  });
});
