import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendComposerDraft, formatShareDraft, parseKlankerProtocol, parseLaunchDeepLink } from "./launchDeepLink.ts";

describe("parseLaunchDeepLink", () => {
  it("returns null for a bare launch or unrelated params", () => {
    assert.equal(parseLaunchDeepLink(""), null);
    assert.equal(parseLaunchDeepLink("?token=abc"), null);
    assert.equal(parseLaunchDeepLink("?view=quick-ask"), null);
    assert.equal(parseLaunchDeepLink("?view=settings"), null);
  });

  it("parses workspace/session/persona deep links", () => {
    const link = parseLaunchDeepLink("?workspace=main&session=s1&persona=nova");
    assert.deepEqual(link, { ws: "main", persona: "nova", session: "s1", view: "", personaExplicit: true });
  });

  it("accepts the legacy ws alias and defaults persona", () => {
    const link = parseLaunchDeepLink("?ws=main&session=s1");
    assert.deepEqual(link, { ws: "main", persona: "default", session: "s1", view: "" });
  });

  it("workspace param wins over the ws alias", () => {
    assert.equal(parseLaunchDeepLink("?workspace=a&ws=b")?.ws, "a");
  });

  it("view=inbox deep-links standalone and alongside a workspace", () => {
    assert.deepEqual(parseLaunchDeepLink("?view=inbox"), { ws: "", persona: "default", session: "", view: "inbox" });
    const link = parseLaunchDeepLink("?workspace=main&view=inbox");
    assert.equal(link?.ws, "main");
    assert.equal(link?.view, "inbox");
  });

  it("view=workbench opens the plugin builder", () => {
    assert.equal(parseLaunchDeepLink("?view=workbench")?.view, "workbench");
    assert.equal(parseKlankerProtocol("web+klanker:workbench")?.view, "workbench");
  });
  it("view=workshop opens the map surface standalone", () => {
    assert.deepEqual(parseLaunchDeepLink("?view=workshop"), { ws: "", persona: "default", session: "", view: "workshop" });
  });

  it("legacy missions and specialists views open the overview", () => {
    assert.equal(parseLaunchDeepLink("?view=missions")?.view, "overview");
    assert.equal(parseLaunchDeepLink("?view=specialists")?.view, "overview");
    const uri = encodeURIComponent("web+klanker://mission?workspace=main");
    const link = parseLaunchDeepLink(`?klanker_uri=${uri}`);
    assert.equal(link?.view, "overview");
    assert.equal(link?.ws, "main");
    assert.equal(parseLaunchDeepLink(`?klanker_uri=${encodeURIComponent("web+klanker://missions")}`)?.view, "overview");
    assert.equal(parseLaunchDeepLink(`?klanker_uri=${encodeURIComponent("web+klanker://specialists")}`)?.view, "overview");
    assert.equal(parseKlankerProtocol("web+klanker://missions")?.view, "overview");
    assert.equal(parseKlankerProtocol("web+klanker://specialists")?.view, "overview");
  });
});

describe("share target and web+klanker launch payloads", () => {
  it("formats title, text, and URL without losing payload sections", () => {
    assert.equal(
      formatShareDraft("Example title", "Body copied from the share sheet", "https://example.com/a"),
      "Example title\n\nBody copied from the share sheet\n\nhttps://example.com/a"
    );
  });

  it("does not duplicate a URL already present in the shared text or title", () => {
    assert.equal(
      formatShareDraft("Example", "Read https://example.com/a now", "https://example.com/a"),
      "Example\n\nRead https://example.com/a now"
    );
    assert.equal(formatShareDraft("https://example.com/a", "", "https://example.com/a"), "https://example.com/a");
  });

  it("parses share_target query params into a draft-only launch intent", () => {
    const link = parseLaunchDeepLink("?share_title=Title&share_text=Body&share_url=https%3A%2F%2Fexample.com%2Fa");
    assert.equal(link?.ws, "");
    assert.equal(link?.draft, "Title\n\nBody\n\nhttps://example.com/a");
  });

  it("appends incoming shared text to an existing composer draft with a blank line", () => {
    assert.equal(appendComposerDraft("typed already", "shared"), "typed already\n\nshared");
    assert.equal(appendComposerDraft("typed already\n", ""), "typed already\n");
    assert.equal(appendComposerDraft("", "shared"), "shared");
  });

  it("parses web+klanker chat protocol links with the klanker alias and prompt", () => {
    const raw = "web+klanker://chat?workspace=main&klanker=nova&prompt=Hello%20there";
    assert.deepEqual(parseKlankerProtocol(raw), {
      ws: "main",
      persona: "nova",
      session: "",
      view: "",
      prompt: "Hello there",
      personaExplicit: true,
    });
    const link = parseLaunchDeepLink(`?protocol=${encodeURIComponent(raw)}`);
    assert.equal(link?.ws, "main");
    assert.equal(link?.persona, "nova");
    assert.equal(link?.draft, "Hello there");
    assert.equal(link?.personaExplicit, true);
  });

  it("supports session and inbox protocol forms", () => {
    const session = parseKlankerProtocol("web+klanker://chat?workspace=main&persona=default&session=s1");
    assert.equal(session?.session, "s1");
    assert.equal(parseKlankerProtocol("web+klanker://inbox")?.view, "inbox");
    assert.equal(parseKlankerProtocol("web+klanker:workshop")?.view, "workshop");
  });

  it("degrades malformed, foreign, or unknown protocol input to null", () => {
    assert.equal(parseKlankerProtocol("not a url"), null);
    assert.equal(parseKlankerProtocol("https://example.com/chat?workspace=x"), null);
    assert.equal(parseKlankerProtocol("web+klanker://unknown?workspace=x"), null);
    assert.equal(parseLaunchDeepLink(`?protocol=${encodeURIComponent("web+klanker://unknown?workspace=x")}`), null);
  });
});
