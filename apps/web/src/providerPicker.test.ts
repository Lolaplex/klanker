import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expandRows, groupRows, parseFreeId, pickerEligible, pickerRows, picksEqual } from "./providerPicker.ts";

const providers = [
  { name: "lmstudio.local", kind: "openai_compat", model: "qwen", models: ["qwen", "deepseek-r1"] },
  { name: "acp.devin", kind: "acp-agent", models: ["opus", "sonnet"], source: "file", command: "devin acp" },
  { name: "echo", kind: "echo", source: "env" },
  { name: "openrouter", kind: "openai_compat", model: "auto" },
];

describe("expandRows", () => {
  it("expands one row per model, provider default for model-less rows", () => {
    const rows = expandRows(providers);
    assert.equal(rows.length, 6); // 2 + 2 + 1 (echo) + 1 (openrouter)
    assert.deepEqual(
      rows.filter((r) => r.provider === "lmstudio.local").map((r) => r.model),
      ["qwen", "deepseek-r1"]
    );
    const echo = rows.find((r) => r.provider === "echo");
    assert.equal(echo?.isDefault, true);
    assert.equal(echo?.model, "");
    const orr = rows.find((r) => r.provider === "openrouter");
    assert.equal(orr?.label, "auto");
  });

  it("auto_discover with no models and no manifest default yields zero rows", () => {
    assert.equal(expandRows([{ name: "openrouter", kind: "openai_compat", auto_discover: true }]).length, 0);
    const withDefault = expandRows([{ name: "openrouter", kind: "openai_compat", auto_discover: true, model: "openai/gpt-5" }]);
    assert.equal(withDefault.length, 1);
    assert.equal(withDefault[0].isDefault, true);
  });

  it("explicit manual mode yields exactly manual models plus an explicit default", () => {
    assert.equal(expandRows([{ name: "custom", kind: "openai_compat", auto_discover: false }]).length, 0);
    assert.deepEqual(
      expandRows([{ name: "custom", kind: "openai_compat", auto_discover: false, model: "d", models: ["a", "b"] }]).map((r) => r.model),
      ["a", "b", "d"],
      "an explicit default outside the manual list is appended once"
    );
    assert.deepEqual(
      expandRows([{ name: "custom", kind: "openai_compat", auto_discover: false, model: "d", models: ["a", "d"] }]).map((r) => r.model),
      ["a", "d"],
      "relay-merged default models must not duplicate"
    );
    assert.equal(expandRows([{ name: "legacy", kind: "openai_compat" }]).length, 0, "a bare legacy provider is a category, never a pseudo-model row");
    const legacyDefault = expandRows([{ name: "legacy", kind: "openai_compat", model: "d" }]);
    assert.equal(legacyDefault.length, 1, "old relays keep the provider-default row only when a manifest default exists");
    assert.equal(legacyDefault[0].model, "");
    assert.equal(legacyDefault[0].displayModel, "d");
    assert.deepEqual(
      expandRows([{ name: "legacy", kind: "openai_compat", model: "d", models: ["a"] }]).map((r) => r.model),
      ["a"],
      "old relays keep their exact manual rows; only new explicit auto_discover metadata appends a missing default"
    );
  });

  it("keeps meaningful legacy provider-default entities without inventing LLM pseudo-models", () => {
    for (const row of [
      { name: "echo", kind: "echo", source: "builtin" },
      { name: "openai.default", kind: "openai_compat", source: "env", url_env: "LLM_BASE_URL" },
      { name: "acp.devin", kind: "acp-agent", command: "devin acp" },
    ]) {
      const expanded = expandRows([row]);
      assert.equal(expanded.length, 1, `${row.name} must stay selectable as a provider-default entity`);
      assert.equal(expanded[0].model, "");
    }
    assert.equal(expandRows([{ name: "custom.gateway", kind: "openai_compat", source: "file" }]).length, 0);
  });
});

describe("pickerEligible", () => {
  it("hides only explicitly unconfigured required-key LLM rows", () => {
    assert.equal(pickerEligible({ name: "openrouter", kind: "openai_compat", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: false }), false);
    assert.equal(pickerEligible({ name: "openrouter", kind: "openai_compat", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: true }), true);
    assert.equal(pickerEligible({ name: "openrouter", kind: "openai_compat", key_env: "OPENROUTER_API_KEY" }), true, "old relays without readiness metadata stay visible");
  });

  it("keeps keyless locals and ACP rows eligible", () => {
    assert.equal(pickerEligible({ name: "lmstudio", kind: "openai_compat", key_env: "LMSTUDIO_API_KEY", key_required: false, key_configured: false }), true);
    assert.equal(pickerEligible({ name: "acp.devin", kind: "acp-agent", key_env: "ANY", key_required: true, key_configured: false }), true);
  });
});

describe("pickerRows", () => {
  it("favorites first, tail deduped", () => {
    const { favorites, rows } = pickerRows(providers, [
      { provider: "acp.devin", model: "sonnet" },
    ]);
    assert.equal(favorites.length, 1);
    assert.equal(favorites[0].model, "sonnet");
    assert.equal(
      rows.some((r) => r.provider === "acp.devin" && r.model === "sonnet"),
      false
    );
  });

  it("favorite for an unknown provider still renders", () => {
    const { favorites } = pickerRows(providers, [
      { provider: "acp.offline", model: "gone" },
    ]);
    assert.equal(favorites[0].label, "gone");
  });

  it("filter matches provider, model, and provider:model", () => {
    assert.equal(pickerRows(providers, [], "devin").rows.length, 2);
    assert.equal(pickerRows(providers, [], "opus").rows.length, 1);
    assert.equal(pickerRows(providers, [], "acp.devin:sonnet").rows.length, 1);
    assert.equal(pickerRows(providers, [], "zzz").rows.length, 0);
  });

  it("ranks search results exact before prefix before substring", () => {
    const searchProviders = [
      { name: "za", kind: "openai_compat", models: ["xxgpt-5"] },
      { name: "zb", kind: "openai_compat", models: ["gpt-5-pro"] },
      { name: "zc", kind: "openai_compat", models: ["gpt-5"] },
    ];
    assert.deepEqual(
      pickerRows(searchProviders, [], "gpt-5").rows.map((r) => r.provider),
      ["zc", "zb", "za"]
    );
  });

  it("filters ineligible providers and their favorites without hiding old-relay rows", () => {
    const rows = [
      { name: "openrouter", kind: "openai_compat", key_env: "OPENROUTER_API_KEY", key_required: true, key_configured: false, models: ["gpt"] },
      { name: "lmstudio", kind: "openai_compat", key_env: "LMSTUDIO_API_KEY", key_required: false, key_configured: false, models: ["qwen"] },
      { name: "legacy", kind: "openai_compat", key_env: "LLM_API_KEY", models: ["old"] },
    ];
    const picked = pickerRows(rows, [{ provider: "openrouter", model: "gpt" }]);
    assert.deepEqual(picked.rows.map((r) => r.provider), ["lmstudio", "legacy"]);
    assert.equal(picked.favorites.length, 0, "favorite on an explicitly ineligible provider must not become a selectable ghost row");
  });
});

describe("groupRows", () => {
  it("groups by provider preserving order", () => {
    const groups = groupRows(expandRows(providers));
    assert.deepEqual(
      groups.map((g) => g.provider),
      ["lmstudio.local", "acp.devin", "echo", "openrouter"]
    );
    assert.equal(groups[1].rows.length, 2);
  });

  it("never emits empty provider sections", () => {
    assert.deepEqual(groupRows([]), []);
    assert.equal(groupRows(expandRows([{ name: "openai", kind: "openai_compat", auto_discover: true }])).length, 0);
  });
});

describe("parseFreeId", () => {
  it("provider:model splits on the first colon", () => {
    assert.deepEqual(parseFreeId("acp.devin:opus", providers), {
      provider: "acp.devin",
      model: "opus",
    });
    assert.deepEqual(parseFreeId("acp.devin:", providers), {
      provider: "acp.devin",
      model: "",
    });
  });

  it("bare provider name = provider default", () => {
    assert.deepEqual(parseFreeId("echo", providers), { provider: "echo", model: "" });
  });

  it("bare model id resolves its single owner", () => {
    assert.deepEqual(parseFreeId("deepseek-r1", providers), {
      provider: "lmstudio.local",
      model: "deepseek-r1",
    });
  });

  it("unambiguous-free ids fall back to the current provider or empty", () => {
    assert.deepEqual(parseFreeId("custom-id", providers, "echo"), {
      provider: "echo",
      model: "custom-id",
    });
    assert.deepEqual(parseFreeId("custom-id", providers), { provider: "", model: "custom-id" });
  });

  it("empty input returns null", () => {
    assert.equal(parseFreeId("   ", providers), null);
  });
});

describe("picksEqual", () => {
  it("compares provider+model loosely", () => {
    assert.equal(picksEqual({ provider: "a", model: "" }, { provider: "a" }), true);
    assert.equal(picksEqual(null, { provider: "", model: "" }), true);
    assert.equal(picksEqual({ provider: "a", model: "m" }, { provider: "a", model: "n" }), false);
  });
});
