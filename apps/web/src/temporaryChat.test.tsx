import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { loadBucket, mintSessionId, saveBucket, type ChatBucket, type DeskChat } from "./chatBuckets.ts";
import { useTemporaryChat } from "./hooks/useTemporaryChat.ts";
import { api } from "./services/api.ts";
import type { KlankerInstance } from "./types/klanker.ts";

const inst = { id: "i", url: "http://localhost" } as unknown as KlankerInstance;
const chat = (id: string, session: string, temporary?: boolean): DeskChat => ({ id, session, temporary, messages: [] });
const original = api.deleteSession;

let setChats: React.Dispatch<React.SetStateAction<Record<string, ChatBucket>>>;
let chats: Record<string, ChatBucket> = {};
let gone: { session: string; keepalive: boolean }[] = [];

function Probe({ start }: { start: ChatBucket }) {
  const [state, set] = useState<Record<string, ChatBucket>>({ "w default": start });
  chats = state;
  setChats = set;
  const bucket = state["w default"];
  useTemporaryChat({
    inst, ws: "w", persona: "default", selKey: "w default", setChats: set, onProblem: () => {},
    openChat: bucket.items.find((i) => i.id === bucket.openId) ?? null,
  });
  return null;
}

async function mount(start: ChatBucket) {
  gone = [];
  api.deleteSession = async (_i, _w, _p, session, keepalive = false) => { gone.push({ session, keepalive }); };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe start={start} />));
  return root;
}
const open = (id: string) => act(async () => setChats((p) => ({ "w default": { ...p["w default"], openId: id } })));

afterEach(() => { api.deleteSession = original; localStorage.clear(); });

describe("temporary chat", () => {
  it("is deleted when another chat is opened, and only then", async () => {
    const root = await mount({ openId: "t", items: [chat("t", "ses_tmp1", true), chat("n", "ses_n")] });
    await act(async () => setChats((p) => ({ ...p })));
    assert.deepEqual(gone, []);
    await open("n");
    assert.deepEqual(gone, [{ session: "ses_tmp1", keepalive: false }]);
    assert.deepEqual(chats["w default"].items.map((i) => i.id), ["n"]);
    act(() => root.unmount());
  });

  it("never deletes a normal chat", async () => {
    const root = await mount({ openId: "a", items: [chat("a", "ses_a"), chat("b", "ses_b")] });
    await open("b");
    assert.deepEqual(gone, []);
    act(() => root.unmount());
  });

  it("goes with the page, but not when the browser keeps the page", async () => {
    const root = await mount({ openId: "t", items: [chat("t", "ses_tmp1", true)] });
    const leave = (persisted: boolean) => {
      const event = new window.Event("pagehide");
      Object.defineProperty(event, "persisted", { value: persisted });
      window.dispatchEvent(event);
    };
    leave(true);
    assert.deepEqual(gone, []);
    leave(false);
    assert.deepEqual(gone, [{ session: "ses_tmp1", keepalive: true }]);
    act(() => root.unmount());
  });

  it("is never written into the browser and is recognisable for the server", () => {
    assert.match(mintSessionId(true), /^ses_tmp[a-f0-9]{12}$/);
    assert.doesNotMatch(mintSessionId(), /^ses_tmp/);
    saveBucket("w default", { openId: "t", items: [chat("t", "ses_tmp1", true), chat("n", "ses_n")] });
    assert.deepEqual(loadBucket("w default")?.items.map((i) => i.id), ["n"]);
  });
});
