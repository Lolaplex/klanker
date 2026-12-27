import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACP_AGENT_PRESETS,
  CURATED_PROVIDER_PRESETS,
  filterVisibleProviders,
  mergeAcpAgentCatalog,
  normalizeAcpAgentRows,
  readShowTestProviders,
  writeShowTestProviders,
} from "./services/providerCatalog.ts";
import type { ProviderRow } from "./types/klanker.ts";

const row = (name: string, kind: string, command = ""): ProviderRow => ({
  name,
  kind,
  command,
  configurable: true,
  source: "file",
} as ProviderRow);

describe("W8 provider filtering", () => {
  const rows = [
    row("openrouter", "openai_compat"),
    row("echo", "echo"),
    row("scripted.tool", "scripted.tool"),
    row("scripted", "scripted"),
    row("acp.cursor", "acp"),
    row("acp.devin", "acp-agent", "devin acp"),
  ];

  it("hides echo, scripted fixtures and broken legacy ACP stubs by default", () => {
    assert.deepEqual(filterVisibleProviders(rows, false).map((r) => r.name), ["openrouter", "acp.devin"]);
  });

  it("the legacy show-test preference persists but never exposes fixtures", () => {
    assert.deepEqual(filterVisibleProviders(rows, true).map((r) => r.name), ["openrouter", "acp.devin"]);
    writeShowTestProviders(true);
    assert.equal(readShowTestProviders(), true);
    writeShowTestProviders(false);
    assert.equal(readShowTestProviders(), false);
  });

});

describe("W8 curated provider and ACP catalog", () => {
  it("ships the exact curated model-provider presets", () => {
    const byId = new Map(CURATED_PROVIDER_PRESETS.map((p) => [p.id, p]));
    assert.equal(byId.get("openrouter")?.url, "https://openrouter.ai/api/v1");
    assert.equal(byId.get("openrouter")?.keyEnv, "OPENROUTER_API_KEY");
    assert.equal(byId.get("openai")?.url, "https://api.openai.com/v1");
    assert.equal(byId.get("openai")?.keyEnv, "OPENAI_API_KEY");
    assert.equal(byId.get("gemini")?.url, "https://generativelanguage.googleapis.com/v1beta/openai");
    assert.equal(byId.get("gemini")?.keyEnv, "GEMINI_API_KEY");
    assert.equal(byId.get("lmstudio")?.url, "http://127.0.0.1:1234/v1");
    assert.equal(byId.get("lmstudio")?.keyEnv, "LMSTUDIO_API_KEY");
    assert.equal(byId.get("lmstudio")?.keyRequired, false);
    assert.equal(byId.get("ollama")?.url, "http://127.0.0.1:11434/v1");
    assert.equal(byId.get("ollama")?.keyEnv, "OLLAMA_API_KEY");
    assert.equal(byId.get("ollama")?.keyRequired, false);
  });

  it("ships current ACP presets and merges optional relay detection rows", () => {
    const byId = new Map(ACP_AGENT_PRESETS.map((a) => [a.id, a]));
    assert.equal(byId.get("devin")?.command, "devin acp");
    assert.equal(byId.get("claude")?.command, "claude-agent-acp");
    assert.equal(byId.get("codex")?.command, "codex-acp");
    const normalized = normalizeAcpAgentRows([{ id: "devin", installed: true, path: "C:/tools/devin.exe" }]);
    assert.equal(normalized[0]?.installed, true);
    const merged = mergeAcpAgentCatalog([{ id: "devin", installed: true, path: "C:/tools/devin.exe" }], true);
    assert.equal(merged.find((a) => a.id === "devin")?.installed, true);
    assert.equal(merged.find((a) => a.id === "codex")?.installed, false);
    const fallback = mergeAcpAgentCatalog(null, false);
    assert.equal(fallback.every((a) => a.detectionUnavailable), true);
  });

});
