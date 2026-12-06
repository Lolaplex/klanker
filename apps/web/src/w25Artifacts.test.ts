import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  artifactsFromTurnEvent,
  humanSize,
  isImageArtifact,
  mergeArtifacts,
  normalizeArtifactRef,
  safeArtifactPath,
} from "./artifacts.ts";
import { artifactUrl } from "./services/api.ts";
import { attachSessionArtifacts, eventsToMessages } from "./chatSync.ts";
import { ArtifactStrip } from "./components/ArtifactStrip.tsx";
import type { ArtifactRef, KlankerInstance } from "./types/klanker.ts";

// W25-06 oracle (klanker#219): artifact URL safety, stream merge/dedupe,
// session hydration, strip rendering (image / file chip / loud error).

const inst: KlankerInstance = {
  id: "local",
  name: "local",
  slug: "local",
  role: "default",
  provider: "test",
  model: "test",
  base_url: "https://relay.example.com",
  workspace: "",
  lock_workspace: false,
  port: 0,
  system_prompt: "",
  kind: "remote",
  endpoint: { base_url: "https://relay.example.com" },
  created_at: "",
  updated_at: "",
};

const imgRef: ArtifactRef = {
  id: "art_img1",
  name: "plot.png",
  mime: "image/png",
  kind: "image",
  size: 12_288,
  url: "/v1/workspaces/default/artifacts/art_img1",
};

const fileRef: ArtifactRef = {
  id: "art_file1",
  name: "report.pdf",
  mime: "application/pdf",
  kind: "pdf",
  size: 1_435_648,
  url: "/v1/workspaces/default/artifacts/art_file1",
};

async function renderInDom(el: React.ReactElement): Promise<{ html: () => string; unmount: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(el);
  });
  return {
    html: () => host.innerHTML,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe("artifactUrl safety", () => {
  it("builds a relay-qualified URL for a workspace artifact path", () => {
    const url = artifactUrl(inst, imgRef);
    assert.equal(url, "https://relay.example.com/v1/workspaces/default/artifacts/art_img1");
  });

  it("appends ?download=1 when requested", () => {
    const url = artifactUrl(inst, imgRef, { download: true });
    assert.equal(url, "https://relay.example.com/v1/workspaces/default/artifacts/art_img1?download=1");
  });

  it("rejects file:// urls outright", () => {
    assert.equal(safeArtifactPath({ ...imgRef, url: "file:///C:/tmp/plot.png" }), null);
    assert.equal(artifactUrl(inst, { ...imgRef, url: "file:///C:/tmp/plot.png" }), "");
  });

  it("rejects raw local filesystem paths", () => {
    assert.equal(safeArtifactPath({ ...imgRef, url: "C:\\Users\\x\\plot.png" }), null);
    assert.equal(safeArtifactPath({ ...imgRef, url: "/tmp/plot.png" }), null);
    assert.equal(safeArtifactPath({ ...imgRef, url: "" }), null);
  });

  it("rejects non-artifact relay paths and foreign absolute urls", () => {
    assert.equal(safeArtifactPath({ ...imgRef, url: "/v1/chat/stream" }), null);
    assert.equal(safeArtifactPath({ ...imgRef, url: "https://evil.example.com/x.png" }), null);
    assert.equal(safeArtifactPath({ ...imgRef, url: "javascript:alert(1)" }), null);
  });

  it("keeps same-origin absolute urls that target the artifact route and blocks foreign origins", () => {
    const abs = "https://relay.example.com/v1/workspaces/default/artifacts/art_img1";
    assert.equal(safeArtifactPath({ ...imgRef, url: abs }), abs);
    assert.equal(artifactUrl(inst, { ...imgRef, url: abs }), abs);
    const foreign = "https://evil.example.com/v1/workspaces/default/artifacts/art_img1";
    assert.equal(artifactUrl(inst, { ...imgRef, url: foreign }), "");
    assert.equal(safeArtifactPath({ ...imgRef, url: "/v1/workspaces/default/secrets" }), null);
    assert.equal(safeArtifactPath({ ...imgRef, url: "/v1/workspaces/default/artifacts/../../etc/passwd" }), null);
  });
});

describe("stream artifact merging", () => {
  it("extracts refs from artifact/artifacts/tool_end/trailer frames", () => {
    const single = artifactsFromTurnEvent({ type: "artifact", artifact: imgRef });
    assert.equal(single.length, 1);
    assert.equal(single[0].id, "art_img1");
    const list = artifactsFromTurnEvent({ type: "artifacts", artifacts: [imgRef, fileRef] });
    assert.equal(list.length, 2);
    const toolEnd = artifactsFromTurnEvent({ type: "tool_end", artifacts: [imgRef] });
    assert.equal(toolEnd.length, 1);
    const trailer = artifactsFromTurnEvent({ type: "trailer", artifacts: [fileRef] });
    assert.equal(trailer.length, 1);
  });

  it("ignores frames without artifacts", () => {
    assert.equal(artifactsFromTurnEvent({ type: "delta" }).length, 0);
    assert.equal(artifactsFromTurnEvent({ type: "status" }).length, 0);
  });

  it("dedupes by id across frames and merges later fields", () => {
    let acc = mergeArtifacts(undefined, artifactsFromTurnEvent({ type: "tool_end", artifacts: [{ ...imgRef, sha256: undefined }] }));
    acc = mergeArtifacts(acc, artifactsFromTurnEvent({ type: "artifact", artifact: fileRef }));
    acc = mergeArtifacts(acc, artifactsFromTurnEvent({ type: "trailer", artifacts: [{ ...imgRef, sha256: "abc" }, fileRef] }));
    assert.equal(acc.length, 2);
    assert.equal(acc[0].id, "art_img1");
    assert.equal(acc[0].sha256, "abc", "later trailer row upgrades the earlier ref");
    assert.equal(acc[1].id, "art_file1");
  });

  it("drops malformed rows without killing valid ones", () => {
    const refs = artifactsFromTurnEvent({ type: "artifacts", artifacts: [null, { id: "x" }, imgRef, 42] });
    assert.equal(refs.length, 1);
    assert.equal(refs[0].id, "art_img1");
  });
});

describe("session history hydration", () => {
  it("attaches event-level artifacts to restored assistant messages", () => {
    const events = [
      { type: "message", ts: "2026-01-01T00:00:00Z", metadata: { role: "user", content: "draw" } },
      {
        type: "message",
        ts: "2026-01-01T00:00:05Z",
        metadata: { role: "assistant", content: "here" },
        artifacts: [imgRef, fileRef],
      },
    ];
    const msgs = eventsToMessages(events as never);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].artifacts, undefined);
    assert.equal(msgs[1].artifacts?.length, 2);
    assert.equal(msgs[1].artifacts?.[0].id, "art_img1");
  });

  it("hydrates metadata.binary_refs as a legacy alias", () => {
    const events = [
      {
        type: "message",
        ts: "2026-01-01T00:00:05Z",
        metadata: { role: "assistant", content: "here", binary_refs: [imgRef] },
      },
    ];
    const msgs = eventsToMessages(events as never);
    assert.equal(msgs[0].artifacts?.length, 1);
  });

  it("folds session top-level artifacts onto the last assistant message", () => {
    const events = [
      { type: "message", ts: "2026-01-01T00:00:00Z", metadata: { role: "user", content: "draw" } },
      { type: "message", ts: "2026-01-01T00:00:05Z", metadata: { role: "assistant", content: "here" } },
    ];
    const msgs = attachSessionArtifacts(eventsToMessages(events as never), [imgRef]);
    assert.equal(msgs[0].artifacts, undefined, "user messages never receive artifacts");
    assert.equal(msgs[1].artifacts?.length, 1);
  });

  it("does not duplicate refs a message already carries", () => {
    const events = [
      {
        type: "message",
        ts: "2026-01-01T00:00:05Z",
        metadata: { role: "assistant", content: "here" },
        artifacts: [imgRef],
      },
    ];
    const msgs = attachSessionArtifacts(eventsToMessages(events as never), [imgRef, fileRef]);
    assert.equal(msgs[0].artifacts?.length, 2, "only the fresh file ref is added");
    assert.deepEqual(msgs[0].artifacts?.map((r) => r.id), ["art_img1", "art_file1"]);
  });
});

describe("artifact classification and formatting", () => {
  it("detects safe raster images by kind or mime and never inlines SVG", () => {
    assert.equal(isImageArtifact(imgRef), true);
    assert.equal(isImageArtifact({ ...imgRef, kind: undefined, mime: "image/webp" }), true);
    assert.equal(isImageArtifact(fileRef), false);
    assert.equal(isImageArtifact({ ...imgRef, kind: "image", mime: "image/svg+xml" }), false);
    assert.equal(isImageArtifact({ ...imgRef, kind: "file", mime: "image/svg+xml" }), false);
  });

  it("formats human sizes", () => {
    assert.equal(humanSize(812), "812 B");
    assert.equal(humanSize(12_288), "12 KB");
    assert.equal(humanSize(1_435_648), "1.4 MB");
    assert.equal(humanSize(undefined), "");
  });

  it("normalizeArtifactRef requires id and name", () => {
    assert.equal(normalizeArtifactRef(null), null);
    assert.equal(normalizeArtifactRef({ id: "x" }), null);
    assert.equal(normalizeArtifactRef({ name: "x" }), null);
    assert.equal(normalizeArtifactRef(imgRef)?.id, "art_img1");
  });
});

describe("ArtifactStrip rendering", () => {
  function stubFetchBlobs(handler?: (url: string) => Response) {
    const orig = globalThis.fetch;
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (handler) return handler(url);
      return new Response(blob, { status: 200 });
    };
    return () => {
      (globalThis as { fetch: unknown }).fetch = orig;
    };
  }

  function stubObjectUrls() {
    const g = globalThis as { URL: typeof URL };
    const origCreate = g.URL.createObjectURL;
    const origRevoke = g.URL.revokeObjectURL;
    g.URL.createObjectURL = () => "blob:mock";
    g.URL.revokeObjectURL = () => undefined;
    return () => {
      g.URL.createObjectURL = origCreate;
      g.URL.revokeObjectURL = origRevoke;
    };
  }

  it("renders nothing for an empty artifact list", async () => {
    const r = await renderInDom(React.createElement(ArtifactStrip, { instance: inst, artifacts: [] }));
    assert.equal(r.html(), "");
    r.unmount();
  });

  it("renders an inline image preview with caption and download control", async () => {
    const restoreFetch = stubFetchBlobs();
    const restoreUrls = stubObjectUrls();
    const r = await renderInDom(React.createElement(ArtifactStrip, { instance: inst, artifacts: [imgRef] }));
    // flush the async blob load
    await act(async () => {
      await new Promise((res) => setTimeout(res, 10));
    });
    const html = r.html();
    assert.match(html, /data-testid="artifact-strip"/);
    assert.match(html, /data-testid="artifact-image"/);
    assert.match(html, /<img[^>]+alt="plot\.png"/);
    assert.match(html, /plot\.png/);
    assert.match(html, /12 KB/);
    assert.match(html, /data-testid="artifact-download"/);
    r.unmount();
    restoreFetch();
    restoreUrls();
  });

  it("renders a compact file chip for non-image artifacts", async () => {
    const restoreFetch = stubFetchBlobs();
    const restoreUrls = stubObjectUrls();
    const r = await renderInDom(React.createElement(ArtifactStrip, { instance: inst, artifacts: [fileRef] }));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 10));
    });
    const html = r.html();
    assert.match(html, /data-testid="artifact-file"/);
    assert.match(html, /report\.pdf/);
    assert.match(html, /1\.4 MB/);
    assert.match(html, /data-testid="artifact-download"/);
    assert.ok(!/data-testid="artifact-image"/.test(html), "pdf never renders as an image");
    r.unmount();
    restoreFetch();
    restoreUrls();
  });

  it("shows a loud error state instead of a silent broken image", async () => {
    const restoreFetch = stubFetchBlobs(() => new Response("not found", { status: 404 }));
    const restoreUrls = stubObjectUrls();
    const r = await renderInDom(React.createElement(ArtifactStrip, { instance: inst, artifacts: [imgRef] }));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 10));
    });
    const html = r.html();
    assert.match(html, /data-testid="artifact-error"/);
    assert.match(html, /Artifact unavailable: plot\.png/);
    assert.match(html, /data-testid="artifact-retry"/);
    assert.ok(!/<img/.test(html), "no silent broken image frame");
    r.unmount();
    restoreFetch();
    restoreUrls();
  });

  it("renders unroutable refs as loud errors, never file:// links", async () => {
    const bad: ArtifactRef = { ...fileRef, id: "art_bad", url: "file:///etc/passwd" };
    const r = await renderInDom(React.createElement(ArtifactStrip, { instance: inst, artifacts: [bad] }));
    const html = r.html();
    assert.match(html, /data-testid="artifact-error"/);
    assert.ok(!/file:\/\//.test(html), "file:// never reaches the dom");
    r.unmount();
  });

  it("renders mixed image+file sets side by side", async () => {
    const restoreFetch = stubFetchBlobs();
    const restoreUrls = stubObjectUrls();
    const r = await renderInDom(React.createElement(ArtifactStrip, { instance: inst, artifacts: [imgRef, fileRef] }));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 10));
    });
    const html = r.html();
    assert.match(html, /data-testid="artifact-image"/);
    assert.match(html, /data-testid="artifact-file"/);
    r.unmount();
    restoreFetch();
    restoreUrls();
  });
});
