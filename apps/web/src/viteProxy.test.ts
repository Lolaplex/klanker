import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import { createServer as createNetServer } from "node:net";
import { createLogger, createServer } from "vite";
import {
  configureQuietProxy,
  createQuietProxyErrorHandler,
  isConnectionRefusedError,
  quietLocalProxyOptions,
} from "./lib/viteProxy.ts";

function refused() {
  return Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8787"), { code: "ECONNREFUSED" });
}

function aggregateRefused() {
  return new AggregateError([refused()], "connect ECONNREFUSED");
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: undefined as Record<string, string> | undefined,
    body: "",
    headersSent: false,
    writableEnded: false,
    writeHead(statusCode: number, headers: Record<string, string>) {
      this.statusCode = statusCode;
      this.headers = headers;
      this.headersSent = true;
      return this;
    },
    end(body?: string) {
      this.body = body || "";
      this.writableEnded = true;
    },
  };
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

describe("viteProxy helper", () => {
  it("detects direct and AggregateError connection refusals", () => {
    assert.equal(isConnectionRefusedError(refused()), true);
    assert.equal(isConnectionRefusedError(aggregateRefused()), true);
    assert.equal(isConnectionRefusedError(new Error("boom")), false);
  });

  it("answers ECONNREFUSED with calm 503 JSON and throttles notices to one per 15 seconds", () => {
    let now = 1_000;
    const notices: string[] = [];
    const handler = createQuietProxyErrorHandler({
      target: "http://127.0.0.1:8787",
      notice: (msg) => notices.push(msg),
      error: () => assert.fail("connection refusal must not be an error"),
      now: () => now,
    });
    for (let i = 0; i < 3; i += 1) {
      const res = fakeResponse();
      handler(aggregateRefused(), {}, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.headers?.["Content-Type"], "application/json");
      assert.deepEqual(JSON.parse(res.body), { ok: false, starting: true, error: "backend_starting" });
    }
    assert.deepEqual(notices, ["[vite] waiting for klanker backend on 127.0.0.1:8787..."]);
    now += 15_001;
    handler(refused(), {}, fakeResponse());
    assert.equal(notices.length, 2);
  });

  it("ends websocket sockets safely without throwing", () => {
    const handler = createQuietProxyErrorHandler({ target: "http://127.0.0.1:8787", notice: () => {}, error: () => {} });
    let ended = 0;
    const socket = {
      writableEnded: false,
      end() {
        ended += 1;
        this.writableEnded = true;
      },
    };
    assert.doesNotThrow(() => handler(refused(), {}, socket));
    assert.equal(ended, 1);
  });

  it("returns concise 502 JSON for unexpected proxy errors", () => {
    const errors: string[] = [];
    const handler = createQuietProxyErrorHandler({ target: "http://127.0.0.1:8787", notice: () => {}, error: (msg) => errors.push(msg) });
    const res = fakeResponse();
    handler(new Error("upstream exploded"), {}, res);
    assert.equal(res.statusCode, 502);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: "proxy_error" });
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("upstream exploded"));
    assert.ok(!errors[0].includes("at "), "concise log must not contain a stack trace");
  });

  it("suppresses exactly Vite's post-configure default error listener while keeping ours", () => {
    const proxy = new EventEmitter() as unknown as { on(event: string, listener: (...args: unknown[]) => void): unknown; emit(event: string, ...args: unknown[]): boolean };
    configureQuietProxy(proxy as never, "http://127.0.0.1:8787", { notice: () => {}, error: () => {} });
    let viteDefaultCalls = 0;
    proxy.on("error", () => {
      viteDefaultCalls += 1;
    });
    const res = fakeResponse();
    assert.equal(proxy.emit("error", refused(), {}, res), true);
    assert.equal(viteDefaultCalls, 0, "Vite default listener leaked and would print http proxy error stacks");
    assert.equal(res.statusCode, 503);
  });
});

describe("Vite 6 proxy integration", () => {
  it("serves 503 without any http proxy error or ECONNREFUSED stack trace", async () => {
    const backendPort = await freePort();
    const vitePort = await freePort();
    const notices: string[] = [];
    const helperErrors: string[] = [];
    const viteErrors: string[] = [];
    const baseLogger = createLogger();
    const customLogger = {
      ...baseLogger,
      error: (msg: string) => {
        viteErrors.push(String(msg));
      },
    };
    const server = await createServer({
      configFile: false,
      root: process.cwd(),
      appType: "custom",
      optimizeDeps: { noDiscovery: true, include: [] },
      customLogger: customLogger as never,
      server: {
        host: "127.0.0.1",
        port: vitePort,
        strictPort: true,
        proxy: {
          "/v1": quietLocalProxyOptions(`http://127.0.0.1:${backendPort}`, {
            notice: (msg) => notices.push(msg),
            error: (msg) => helperErrors.push(msg),
          }),
        },
      },
    });
    try {
      await server.listen();
      const response = await fetch(`http://127.0.0.1:${vitePort}/v1/auth/status`);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, starting: true, error: "backend_starting" });
    } finally {
      await server.close();
    }
    const viteLog = viteErrors.join("\n");
    assert.equal(viteLog.includes("http proxy error"), false, `Vite default proxy logger fired:\n${viteLog}`);
    assert.equal(viteLog.includes("ECONNREFUSED"), false, `ECONNREFUSED leaked into Vite log:\n${viteLog}`);
    assert.equal(viteLog.includes("AggregateError"), false, `AggregateError leaked into Vite log:\n${viteLog}`);
    assert.deepEqual(helperErrors, []);
    assert.deepEqual(notices, ["[vite] waiting for klanker backend on 127.0.0.1:" + backendPort + "..."]);
  });
});
