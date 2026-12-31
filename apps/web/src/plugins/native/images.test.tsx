import "../../testing/domSetup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { PluginBridge } from "../bridge.ts";
import ImagesPanel from "./ImagesPanel.tsx";

const PNG = "data:image/png;base64,aaaa";
const PNG_EDITED = "data:image/png;base64,bbbb";

type Invoke = { capabilityId: string; params: Record<string, unknown> };
type FixtureArtifact = {
  artifact_id: string;
  prompt: string;
  provider: string;
  parent_artifact_id?: string | null;
  data_url?: string;
};
type FixtureList = {
  artifacts: FixtureArtifact[];
  providers: Array<{ name: string; configured: boolean; required_setting: string }>;
};

function answer(payload: unknown) {
  return { output: { isError: false, content: [{ type: "text", text: JSON.stringify(payload) }] } };
}

function makeBridge(list: FixtureList) {
  const calls: Invoke[] = [];
  let currentList: FixtureList = { artifacts: [...list.artifacts], providers: [...list.providers] };
  const bridge = {
    capability: {
      invoke: async (capabilityId: string, params: Record<string, unknown>) => {
        calls.push({ capabilityId, params });
        if (capabilityId === "image.list") return answer(currentList);
        if (capabilityId === "image.generate") {
          const artifact = {
            artifact_id: "generated",
            prompt: String(params.prompt ?? ""),
            provider: String(params.provider ?? currentList.providers.find((entry) => entry.configured)?.name ?? "?"),
            data_url: PNG,
          };
          currentList = { ...currentList, artifacts: [...currentList.artifacts, artifact] };
          return answer({ artifact_id: artifact.artifact_id, provider: artifact.provider, prompt: artifact.prompt });
        }
        if (capabilityId === "image.edit") {
          const artifact = {
            artifact_id: "edited",
            parent_artifact_id: String(params.artifact_id ?? ""),
            prompt: String(params.prompt ?? ""),
            provider: String(params.provider ?? currentList.providers.find((entry) => entry.configured)?.name ?? "?"),
            data_url: PNG_EDITED,
          };
          currentList = { ...currentList, artifacts: [...currentList.artifacts, artifact] };
          return answer({
            artifact_id: artifact.artifact_id,
            parent_artifact_id: artifact.parent_artifact_id,
            provider: artifact.provider,
            prompt: artifact.prompt,
          });
        }
        throw new Error(`unexpected capability ${capabilityId}`);
      },
    },
  } as unknown as PluginBridge;
  return { bridge, calls };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
});

async function mount(bridge: PluginBridge) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  };
  await act(async () => {
    root.render(<ImagesPanel bridge={bridge} workspaceId="w" pluginId="image" />);
  });
  await settle();
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, settle };
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected element");
  return value;
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string, eventName = "input") {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
  if (!descriptor?.set) throw new Error("value setter missing");
  descriptor.set.call(element, value);
  element.dispatchEvent(new Event(eventName, { bubbles: true }));
}

function buttonWithText(root: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll("button")).find((entry) => entry.textContent === text);
  return must(button) as HTMLButtonElement;
}

const twoProviders = [
  { name: "openai", configured: true, required_setting: "OPENAI_API_KEY" },
  { name: "gemini", configured: true, required_setting: "GEMINI_API_KEY" },
];

test("generate sends the chosen provider and reloads the images", async () => {
  const { bridge, calls } = makeBridge({ artifacts: [], providers: twoProviders });
  const page = await mount(bridge);
  const textarea = must(page.host.querySelector("textarea"));
  await act(async () => setValue(textarea, "a cat"));
  const select = must(page.host.querySelector("select"));
  await act(async () => setValue(select, "gemini", "change"));
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await page.settle();

  assert.deepEqual(calls.find((call) => call.capabilityId === "image.generate")?.params, { prompt: "a cat", provider: "gemini" });
  assert.equal(calls.filter((call) => call.capabilityId === "image.list").length, 2);
  assert.equal(textarea.value, "");
});

test("an empty prompt sends nothing", async () => {
  const { bridge, calls } = makeBridge({ artifacts: [], providers: twoProviders.slice(0, 1) });
  const page = await mount(bridge);
  const textarea = must(page.host.querySelector("textarea"));
  await act(async () => setValue(textarea, "   "));
  const generate = buttonWithText(page.host, "Generate");
  await act(async () => generate.click());
  await page.settle();

  assert.equal(calls.some((call) => call.capabilityId === "image.generate"), false);
});

test("with no configured provider the missing settings are shown", async () => {
  const { bridge } = makeBridge({
    artifacts: [],
    providers: [
      { name: "openai", configured: false, required_setting: "OPENAI_API_KEY" },
      { name: "gemini", configured: false, required_setting: "GEMINI_API_KEY" },
    ],
  });
  const page = await mount(bridge);
  const empty = must(page.host.querySelector('[data-testid="images-no-provider"]'));
  assert.ok(empty.textContent?.includes("No image service is set up yet."));
  assert.ok(empty.textContent?.includes("OPENAI_API_KEY"));
  assert.ok(empty.textContent?.includes("GEMINI_API_KEY"));
});

test("edit sends the artifact id and shows the edited picture", async () => {
  const original = { artifact_id: "a1", prompt: "first cat", provider: "openai", data_url: PNG };
  const { bridge, calls } = makeBridge({ artifacts: [original], providers: twoProviders });
  const page = await mount(bridge);
  const tile = must(page.host.querySelector<HTMLButtonElement>('[data-testid="images-grid"] button'));
  await act(async () => tile.click());
  await page.settle();
  const dialog = must(page.host.querySelector('[role="dialog"]'));
  const input = must(dialog.querySelector("input"));
  await act(async () => setValue(input, "more blue"));
  const select = must(dialog.querySelector("select"));
  await act(async () => setValue(select, "gemini", "change"));
  const apply = buttonWithText(dialog, "Apply edit");
  await act(async () => apply.click());
  await page.settle();

  assert.deepEqual(calls.find((call) => call.capabilityId === "image.edit")?.params, {
    artifact_id: "a1",
    prompt: "more blue",
    provider: "gemini",
  });
  const shown = must(page.host.querySelector('[role="dialog"]'));
  assert.ok(shown.textContent?.includes("more blue"));
  assert.ok(shown.textContent?.includes("edit of first cat"));
});

test("Escape closes the picture and focus returns to its tile", async () => {
  const original = { artifact_id: "a1", prompt: "first cat", provider: "openai", data_url: PNG };
  const { bridge } = makeBridge({ artifacts: [original], providers: twoProviders.slice(0, 1) });
  const page = await mount(bridge);
  const tile = must(page.host.querySelector<HTMLButtonElement>('[data-testid="images-grid"] button'));
  await act(async () => tile.click());
  await page.settle();
  assert.ok(page.host.querySelector('[role="dialog"]'));

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  await page.settle();

  assert.equal(page.host.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, tile);
});
