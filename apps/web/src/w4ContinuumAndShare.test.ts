import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  parseKlankerProtocolUri,
  parseLaunchDeepLink,
  parseShareTarget,
} from "./launchDeepLink.ts";

describe("H0-2 manifest share target and protocol handler", () => {
  it("advertises the canonical GET share target and web+klanker handler", () => {
    const manifest = JSON.parse(readFileSync("public/manifest.webmanifest", "utf8"));
    assert.deepEqual(manifest.share_target, {
      action: "/share-target",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });
    assert.deepEqual(manifest.protocol_handlers, [{ protocol: "web+klanker", url: "/?klanker_uri=%s" }]);
  });
});

describe("parseShareTarget", () => {
  it("formats title, text, and URL into one clean composer draft", () => {
    assert.deepEqual(parseShareTarget("?title=Example&text=Read%20this&url=https%3A%2F%2Fexample.com%2Fa"), {
      draft: "Example\n\nRead this\n\nhttps://example.com/a",
      title: "Example",
      url: "https://example.com/a",
    });
  });

  it("accepts a URL-only share without inventing metadata", () => {
    assert.deepEqual(parseShareTarget("?url=https%3A%2F%2Fexample.com%2Fa"), {
      draft: "https://example.com/a",
      url: "https://example.com/a",
    });
  });

  it("returns null for empty shares and still reads legacy installed-PWA params", () => {
    assert.equal(parseShareTarget(""), null);
    assert.equal(parseShareTarget("?title=&text=&url="), null);
    assert.equal(parseShareTarget("?share_title=Legacy&share_text=Body")?.draft, "Legacy\n\nBody");
  });
});

describe("parseKlankerProtocolUri", () => {
  it("parses strict chat links with workspace, persona, and prompt", () => {
    assert.deepEqual(parseKlankerProtocolUri("web+klanker://chat?ws=main&persona=nova&prompt=Hello%20there"), {
      action: "chat",
      workspace: "main",
      persona: "nova",
      prompt: "Hello there",
    });
  });

  it("supports open and mission actions", () => {
    assert.deepEqual(parseKlankerProtocolUri("web+klanker://open?workspace=main"), { action: "open", workspace: "main" });
    assert.deepEqual(parseKlankerProtocolUri("web+klanker://mission?ws=main&prompt=scope"), {
      action: "mission",
      workspace: "main",
      prompt: "scope",
    });
  });

  it("rejects malformed, foreign, XSS, and unknown-action protocol input", () => {
    for (const raw of [
      "not a url",
      "https://example.com/chat?ws=main",
      "javascript:alert(1)",
      "web+klanker://unknown?ws=main",
      "web+klanker://chat/extra?ws=main",
      "web+klanker://user:pass@chat?ws=main",
    ]) {
      assert.equal(parseKlankerProtocolUri(raw), null, raw);
    }
  });

  it("strips markup/control characters instead of carrying them into composer state", () => {
    const link = parseKlankerProtocolUri("web+klanker://chat?ws=main%3Cscript%3E&persona=no%3Cva&prompt=%3Cimg%20src=x%3E%0Abody");
    assert.equal(link?.workspace, "mainscript");
    assert.equal(link?.persona, "nova");
    assert.equal(link?.prompt, "img src=x\nbody");
    assert.ok(!link?.prompt?.includes("<"));
    assert.ok(!link?.prompt?.includes(">"));
  });

  it("feeds klanker_uri protocol launches into the launch deep-link draft path", () => {
    const raw = "web+klanker://chat?ws=main&persona=nova&prompt=Hello%20there";
    const link = parseLaunchDeepLink(`?klanker_uri=${encodeURIComponent(raw)}`);
    assert.equal(link?.ws, "main");
    assert.equal(link?.persona, "nova");
    assert.equal(link?.draft, "Hello there");
    assert.equal(link?.personaExplicit, true);
  });
});
