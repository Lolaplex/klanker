import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const ORIGIN = "https://klanker.example";
const CODE = readFileSync("public/sw.js", "utf-8");

/** The real worker against a small server and Cache Storage. */
function workerWith(files: Record<string, string>) {
  const stored = new Map<string, Response>();
  const asked: string[] = [];
  const messages: unknown[] = [];
  const listeners: Record<string, (event: unknown) => void> = {};
  const server = { files, online: true };
  const key = (request: string | { url: string }) => new URL(typeof request === "string" ? request : request.url, ORIGIN).href;
  const basic = (body: string, status = 200) => {
    const res = new Response(body, { status });
    Object.defineProperty(res, "type", { value: "basic" });
    res.clone = () => basic(body, status);
    return res;
  };
  const cache = {
    match: async (request: string | { url: string }) => stored.get(key(request))?.clone(),
    put: async (request: string | { url: string }, res: Response) => void stored.set(key(request), basic(await res.text())),
    keys: async () => [...stored.keys()].map((url) => ({ url })),
    delete: async (request: { url: string }) => stored.delete(request.url),
  };
  const context = {
    URL, Response, Set, Promise, Error, JSON, console,
    caches: { open: async () => cache, keys: async () => ["klanker-shell-v16"], delete: async () => true },
    fetch: async (request: string | { url: string }) => {
      const url = new URL(key(request));
      asked.push(url.pathname);
      if (!server.online) throw new TypeError("offline");
      const body = server.files[url.pathname === "/" ? "/index.html" : url.pathname];
      return body === undefined ? basic("", 404) : basic(body);
    },
    self: {
      location: { origin: ORIGIN },
      addEventListener: (name: string, fn: (event: unknown) => void) => { listeners[name] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {}, matchAll: async () => [{ postMessage: (m: unknown) => messages.push(m) }] },
    },
  };
  vm.runInNewContext(CODE, context);
  /** Dispatch one request; `undefined` means the worker left it to the browser. */
  const open = async (path: string, init: { mode?: string; method?: string; origin?: string } = {}) => {
    let answer: Promise<Response> | undefined;
    const background: Promise<unknown>[] = [];
    listeners.fetch({
      request: { url: `${init.origin ?? ORIGIN}${path}`, method: init.method ?? "GET", mode: init.mode ?? "no-cors" },
      respondWith: (p: Promise<Response>) => { answer = p; },
      waitUntil: (p: Promise<unknown>) => background.push(p),
    });
    const res = await answer?.catch(() => undefined);
    return { handled: !!answer, text: await res?.text(), settle: () => Promise.all(background) };
  };
  const install = async () => {
    const work: Promise<unknown>[] = [];
    listeners.install({ waitUntil: (p: Promise<unknown>) => work.push(p) });
    await Promise.all(work);
  };
  return { open, install, server, asked, messages, paths: () => [...stored.keys()].map((url) => url.slice(ORIGIN.length)) };
}

const page = (name: string, cdn = "") => `<script type="module" src="/assets/${name}.js"></script>${cdn}`;
const build = (name: string, cdn = "") => ({
  "/index.html": page(name, cdn),
  [`/assets/${name}.js`]: name,
  [`/assets/lazy-${name}.js`]: `lazy ${name}`,
  "/assets.json": JSON.stringify([`/assets/${name}.js`, `/assets/lazy-${name}.js`]),
});

describe("service worker", () => {
  it("opens the app without waiting for the server, also from a deep link", async () => {
    const sw = workerWith(build("one"));
    await sw.install();
    sw.server.online = false;
    for (const path of ["/", "/index.html", "/?ws=a&session=b", "/?share_text=hi"]) {
      assert.equal((await sw.open(path, { mode: "navigate" })).text, page("one"), path);
    }
    assert.equal((await sw.open("/assets/lazy-one.js")).text, "lazy one", "chunks loaded on demand are there too");
  });

  it("never asks again for a file with a content hash", async () => {
    const sw = workerWith(build("one"));
    await sw.install();
    sw.asked.length = 0;
    await sw.open("/assets/one.js");
    assert.deepEqual(sw.asked, []);
  });

  it("switches to a new build only when all of it is here, and says so", async () => {
    const sw = workerWith(build("one"));
    await sw.install();
    const two = build("two");
    sw.server.files = { ...two, "/assets/lazy-two.js": undefined as unknown as string };
    await (await sw.open("/", { mode: "navigate" })).settle();
    assert.equal((await sw.open("/", { mode: "navigate" })).text, page("one"), "half a build is not opened");
    assert.deepEqual(sw.messages, []);

    sw.server.files = two;
    await (await sw.open("/", { mode: "navigate" })).settle();
    assert.equal(sw.messages.length, 1);
    assert.equal((await sw.open("/", { mode: "navigate" })).text, page("two"));
    assert.equal((await sw.open("/assets/lazy-one.js")).text, "lazy one", "an open window keeps its build");

    sw.server.files = build("three");
    await (await sw.open("/", { mode: "navigate" })).settle();
    assert.ok(!sw.paths().includes("/assets/one.js"), "older builds are removed");
  });

  it("does not take a script the CDN adds for a new build", async () => {
    const sw = workerWith(build("one", "<script>var r='1';a.src='/cdn-cgi/x.js'</script>"));
    await sw.install();
    sw.server.files = build("one", "<script>var r='2';a.src='/cdn-cgi/x.js'</script>");
    await (await sw.open("/", { mode: "navigate" })).settle();
    assert.deepEqual(sw.messages, []);
    assert.equal((await sw.open("/", { mode: "navigate" })).text, page("one"));
  });

  it("goes to the server when a file of the stored page is missing", async () => {
    const sw = workerWith({ "/index.html": page("one") });
    await sw.install();
    assert.ok(!sw.paths().includes("/index.html"), "a page without its script is not stored");
    sw.server.files = build("two");
    assert.equal((await sw.open("/", { mode: "navigate" })).text, page("two"));
  });

  it("leaves live data, logins, plugin pages and other origins alone", async () => {
    const sw = workerWith(build("one"));
    await sw.install();
    const before = sw.paths();
    for (const [path, init] of [
      ["/v1/workspaces", {}], ["/health", {}], ["/?token=SECRET", { mode: "navigate" }],
      ["/icons/icon-192.png?token=SECRET", {}], ["/plugins/x/dist/index.html", { mode: "navigate" }],
      ["/assets/one.js", { method: "POST" }], ["/assets/one.js", { origin: "https://evil.example" }],
    ] as const) {
      assert.equal((await sw.open(path, init)).handled, false, path);
    }
    await (await sw.open("/?share_text=private", { mode: "navigate" })).settle();
    assert.deepEqual(sw.paths(), before, "an address is never a cache key");
  });
});
