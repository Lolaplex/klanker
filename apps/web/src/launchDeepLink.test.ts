import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseLaunchDeepLink } from "./launchDeepLink.ts";

describe("parseLaunchDeepLink", () => {
  it("returns null for a bare launch or unrelated params", () => {
    assert.equal(parseLaunchDeepLink(""), null);
    assert.equal(parseLaunchDeepLink("?token=abc"), null);
    assert.equal(parseLaunchDeepLink("?view=quick-ask"), null);
    assert.equal(parseLaunchDeepLink("?view=settings"), null);
  });

  it("parses workspace/session/persona deep links", () => {
    const link = parseLaunchDeepLink("?workspace=main&session=s1&persona=nova");
    assert.deepEqual(link, { ws: "main", persona: "nova", session: "s1", view: "" });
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

  it("view=workshop opens the map surface standalone", () => {
    assert.deepEqual(parseLaunchDeepLink("?view=workshop"), { ws: "", persona: "default", session: "", view: "workshop" });
  });
});
