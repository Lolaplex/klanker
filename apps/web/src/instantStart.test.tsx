import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useInstances } from "./hooks/useInstances.ts";
import { until } from "./testing/until.ts";

const KEY = "klanker.web.signed_in";
const realFetch = globalThis.fetch;
let root: Root;
let auth = "";
let selected: string[] = [];
let answer: (status: Response) => void;

function Probe() {
  auth = useInstances({
    onSelectInstance: (inst) => { if (inst) selected.push(inst.id); },
    loadSettings: async () => {},
    setWsNote: () => {},
  }).auth;
  return null;
}

async function start() {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  localStorage.clear();
  window.location.hash = "";
  selected = [];
  const status = new Promise<Response>((resolve) => { answer = resolve; });
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    String(input).includes("/v1/auth/status") ? (await status).clone() : json({ remotes: [] })) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = realFetch;
});

describe("start of the web app", () => {
  it("shows the app before the server has answered when the browser was signed in", async () => {
    localStorage.setItem(KEY, "1");
    await start();
    assert.equal(auth, "ok");
    assert.deepEqual(selected, ["local"]);
    await act(async () => answer(json({ enabled: true, authenticated: false })));
    await until(() => auth === "needed", "a dead session ends at the sign-in");
    assert.equal(localStorage.getItem(KEY), null, "and the next start asks first");
  });

  it("asks the server first in a new browser and for a pairing link", async () => {
    await start();
    assert.equal(auth, "checking");
    await act(async () => answer(json({ enabled: true, authenticated: true })));
    await until(() => auth === "ok", "signed in");
    assert.equal(localStorage.getItem(KEY), "1");
    await act(async () => root.unmount());

    window.location.hash = "#pair=abc123";
    globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
    await start();
    assert.equal(auth, "checking");
  });
});
