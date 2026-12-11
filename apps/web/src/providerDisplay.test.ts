import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { modelDisplayLabel, prettifyModelId } from "./providerDisplay.ts";

// klanker#259: fallback humanization for model ids without a provider-supplied
// name (ACP agents, manual manifest entries). Examples pin the board card's
// exact pairs plus the version-run and vendor-strip edges.
describe("prettifyModelId", () => {
  it("matches the board card examples exactly", () => {
    assert.equal(prettifyModelId("anthropic/claude-haiku-5.5"), "Claude Haiku 5.5");
    assert.equal(prettifyModelId("openai/gpt-5.2"), "GPT 5.2");
  });

  it("applies known-token casing and title-cases the rest", () => {
    assert.equal(prettifyModelId("deepseek-r1"), "DeepSeek R1");
    assert.equal(prettifyModelId("qwen3-coder"), "Qwen3 Coder");
    assert.equal(prettifyModelId("gemini-3-pro-preview"), "Gemini 3 Pro Preview");
    assert.equal(prettifyModelId("mistral-large-2411"), "Mistral Large 2411");
    assert.equal(prettifyModelId("kimi-k2-0905"), "Kimi K2 0905");
    assert.equal(prettifyModelId("mystery-model"), "Mystery Model");
  });

  it("strips vendor prefixes including multi-segment paths", () => {
    assert.equal(prettifyModelId("x/y"), "Y");
    assert.equal(prettifyModelId("accounts/fireworks/models/llama-v3-70b"), "Llama V3 70b");
  });

  it("passes version-ish digit/dot tokens through unchanged", () => {
    assert.equal(prettifyModelId("mistral-large-2411"), "Mistral Large 2411");
    assert.equal(prettifyModelId("llama-3-70b"), "Llama 3 70b");
  });

  it("keeps hyphen-joined version runs joined", () => {
    // `4-5` is one version as written in the id — splitting it into `4 5`
    // would invent two numbers the author never wrote. Digit runs absorb
    // adjacent digit tokens (version + date suffixes stay as written).
    assert.equal(prettifyModelId("claude-sonnet-4-5"), "Claude Sonnet 4-5");
    assert.equal(prettifyModelId("swe-2-1"), "Swe 2-1");
    assert.equal(prettifyModelId("claude-opus-4-20250815"), "Claude Opus 4-20250815");
  });

  it("splits underscore/space/colon runs into word tokens", () => {
    assert.equal(prettifyModelId("some_model"), "Some Model");
    assert.equal(prettifyModelId("claude-3.7-sonnet:thinking"), "Claude 3.7 Sonnet Thinking");
  });

  it("degenerates safely on empty and separator-only input", () => {
    assert.equal(prettifyModelId(""), "");
    assert.equal(prettifyModelId("   "), "");
    assert.equal(prettifyModelId("///"), "///");
  });
});

describe("modelDisplayLabel", () => {
  it("prefers the provider-supplied discovery name verbatim", () => {
    assert.equal(modelDisplayLabel("openai/gpt-5.2", "OpenAI: GPT-5.2"), "OpenAI: GPT-5.2");
    assert.equal(modelDisplayLabel("qwen/qwen3-max", "Qwen: Qwen3 Max"), "Qwen: Qwen3 Max");
  });

  it("falls back to the prettified id when no name exists", () => {
    assert.equal(modelDisplayLabel("openai/gpt-5.2"), "GPT 5.2");
    assert.equal(modelDisplayLabel("openai/gpt-5.2", ""), "GPT 5.2");
    assert.equal(modelDisplayLabel("openai/gpt-5.2", "   "), "GPT 5.2");
  });
});
