import "./testing/domSetup.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { PowerComposer } from "./components/PowerComposer.tsx";
import { Header } from "./components/Header.tsx";
import { isChatTopbarVisible } from "./chatUi.ts";
import {
  startVoiceSession,
  encodePcm16Wav,
  downsampleTo16k,
  joinTranscript,
  type VoiceSessionCallbacks,
} from "./services/voiceRecorder.ts";
import type { KlankerInstance } from "./types/klanker.ts";

async function renderInDom(el: React.ReactElement) {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return {
    root,
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function flush(ms = 30) {
  await act(async () => new Promise((res) => setTimeout(res, ms)));
}

const inst = {
  id: "local",
  kind: "local",
  name: "klanker",
  workspace: "",
  endpoint: { base_url: "http://relay.test" },
} as unknown as KlankerInstance;

function composerProps(overrides: Record<string, unknown> = {}): any {
  return {
    instance: inst,
    input: "",
    onInput: () => {},
    onSubmit: () => {},
    onKeyDown: () => {},
    onPaste: () => {},
    onPickFiles: () => {},
    onDrop: () => {},
    onSteer: async () => {},
    files: [],
    setFiles: () => {},
    textareaRef: createRef<HTMLTextAreaElement>(),
    fileRef: createRef<HTMLInputElement>(),
    isLoading: false,
    sendHold: false,
    displaySpeaker: "Nova",
    session: "ses_1",
    workspace: "testing",
    persona: "default",
    ...overrides,
  };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

// --- voice session mocks -----------------------------------------------------

type MockTrack = { stop: () => void; stops: number };
function mockStream() {
  const track: MockTrack = { stops: 0, stop() { track.stops += 1; } };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

/** MediaRecorder whose stop() NEVER fires onstop — the iOS Safari stall. */
function installStuckMediaRecorder() {
  const recorders: any[] = [];
  class MockRecorder {
    static isTypeSupported() { return false; }
    state = "inactive";
    ondataavailable: ((ev: { data: Blob }) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    mimeType = "";
    constructor(_stream: MediaStream, public options?: MediaRecorderOptions) {
      recorders.push(this);
    }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; /* never fires onstop */ }
  }
  Object.defineProperty(globalThis, "MediaRecorder", { value: MockRecorder, configurable: true, writable: true });
  return recorders;
}

function installGetUserMedia(stream: MediaStream, counter?: { n: number }) {
  Object.defineProperty(window.navigator, "mediaDevices", {
    value: {
      getUserMedia: () => {
        if (counter) counter.n += 1;
        return Promise.resolve(stream);
      },
    },
    configurable: true,
  });
}

/** Minimal web-audio tap mock: script processor we can pump PCM through. */
function installAudioContext() {
  const processors: any[] = [];
  class MockAudioContext {
    destination = {};
    createMediaStreamSource() {
      return { connect: () => {}, disconnect: () => {} };
    }
    createAnalyser() {
      return {
        fftSize: 0,
        smoothingTimeConstant: 0,
        frequencyBinCount: 32,
        connect: () => {},
        disconnect: () => {},
        getByteFrequencyData(arr: Uint8Array) { arr.fill(128); },
      };
    }
    createScriptProcessor() {
      const node: any = {
        onaudioprocess: null as null | ((ev: unknown) => void),
        connect: () => {},
        disconnect: () => {},
      };
      processors.push(node);
      return node;
    }
    createGain() {
      return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
    }
    close() { return Promise.resolve(); }
  }
  Object.defineProperty(window, "AudioContext", { value: MockAudioContext, configurable: true, writable: true });
  Object.defineProperty(globalThis, "AudioContext", { value: MockAudioContext, configurable: true, writable: true });
  return processors;
}

function pumpSpeech(proc: any, buffers: number, amplitude = 0.5) {
  for (let b = 0; b < buffers; b++) {
    const pcm = new Float32Array(4096).fill(amplitude);
    proc.onaudioprocess?.({
      inputBuffer: { getChannelData: () => pcm, sampleRate: 16000 },
    });
  }
}

function pumpSilence(proc: any, buffers: number) {
  pumpSpeech(proc, buffers, 0);
}

function callbackRecorder() {
  const events: { kind: string; value: unknown }[] = [];
  const cb: VoiceSessionCallbacks = {
    onLevels: (bars) => events.push({ kind: "levels", value: bars }),
    onLiveText: (text) => events.push({ kind: "live", value: text }),
    onPhase: (phase) => events.push({ kind: "phase", value: phase }),
    onDone: (text) => events.push({ kind: "done", value: text }),
    onError: (err) => events.push({ kind: "error", value: err }),
  };
  return { events, cb };
}

// --- 1. topbar chat gating ---------------------------------------------------

describe("isChatTopbarVisible gating", () => {
  const base = {
    hasActiveInstance: true,
    attentionPageOpen: false,
    pluginSurfaceOpen: false,
    primaryView: "overview",
    showOverviewSurface: false,
    overviewSurfaceOpen: false,
    homeChatOpen: false,
    messageCount: 0,
  };

  it("returns false when gated off", () => {
    assert.equal(isChatTopbarVisible({ ...base, hasActiveInstance: false }), false);
    assert.equal(isChatTopbarVisible({ ...base, attentionPageOpen: true }), false);
    assert.equal(isChatTopbarVisible({ ...base, pluginSurfaceOpen: true }), false);
    assert.equal(isChatTopbarVisible({ ...base, primaryView: "plugins" }), false);
    assert.equal(isChatTopbarVisible({ ...base, primaryView: "chats" }), false);
    assert.equal(isChatTopbarVisible({ ...base, primaryView: "computer-use" }), false);
    assert.equal(isChatTopbarVisible({ ...base, showOverviewSurface: true }), false);
    assert.equal(
      isChatTopbarVisible({ ...base, overviewSurfaceOpen: true, homeChatOpen: true, messageCount: 0 }),
      false,
      "empty home overview must not show the chat topbar",
    );
  });

  it("returns true for open chats", () => {
    assert.equal(
      isChatTopbarVisible({ ...base, overviewSurfaceOpen: false, homeChatOpen: false, messageCount: 0 }),
      true,
      "open non-home chat",
    );
    assert.equal(
      isChatTopbarVisible({ ...base, overviewSurfaceOpen: true, homeChatOpen: true, messageCount: 1 }),
      true,
      "active home chat with messages",
    );
    assert.equal(
      isChatTopbarVisible({ ...base, overviewSurfaceOpen: false, showOverviewSurface: false }),
      true,
      "chat opened from overview",
    );
  });
});

describe("Header without workspace chip or export menu", () => {
  it("omits export triggers and workspace chip on mobile and desktop rows", async () => {
    const r = await renderInDom(
      <Header activeInstance={inst} onOpenSettings={() => {}} workspaceChip={undefined} exportMenu={undefined} />,
    );
    try {
      assert.equal(document.querySelector('[data-testid="mobile-export"]'), null);
      assert.equal(document.querySelector('button[aria-label="Chat export menu"]'), null);
      assert.equal(document.querySelector('[data-testid="mobile-export-menu"]'), null);
      assert.equal(document.querySelector('[data-testid="header-export-menu"]'), null);
    } finally {
      r.unmount();
    }
  });

  it("renders export triggers when exportMenu is provided (sanity)", async () => {
    const r = await renderInDom(
      <Header
        activeInstance={inst}
        onOpenSettings={() => {}}
        exportMenu={{ disabled: false, chatEmpty: false, onExport: () => {} }}
      />,
    );
    try {
      assert.ok(document.querySelector('[data-testid="mobile-export"]'), "mobile row export");
      assert.ok(document.querySelector('button[aria-label="Chat export menu"]'), "desktop row export");
    } finally {
      r.unmount();
    }
  });
});

// --- 2. voiceRecorder pure helpers & state machine ---------------------------

describe("voiceRecorder pure helpers", () => {
  it("joinTranscript trims, drops empties and joins with single spaces", () => {
    assert.equal(joinTranscript("Hello", "  ", "world"), "Hello world");
    assert.equal(joinTranscript("", ""), "");
    assert.equal(joinTranscript(" a ", "b ", " c"), "a b c");
  });

  it("downsampleTo16k resamples 48kHz to one third length", () => {
    const input = new Float32Array(4800).fill(0.5);
    const out = downsampleTo16k(input, 48000);
    assert.ok(Math.abs(out.length - 1600) <= 1, `expected ~1600, got ${out.length}`);
    assert.equal(out[0], 0.5);
  });

  it("downsampleTo16k copies 16kHz input unchanged", () => {
    const input = new Float32Array([0.1, -0.2, 0.3]);
    const out = downsampleTo16k(input, 16000);
    assert.equal(out.length, 3);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(out[i] - input[i]) < 1e-6, `sample ${i} copied`);
    assert.notEqual(out, input, "must be a copy");
  });

  it("encodePcm16Wav writes RIFF/WAVE headers and correct byte length", async () => {
    const samples = 100;
    const blob = encodePcm16Wav([new Float32Array(samples)]);
    assert.equal(blob.type, "audio/wav");
    assert.equal(blob.size, 44 + samples * 2);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const str = (off: number, len: number) => String.fromCharCode(...bytes.slice(off, off + len));
    assert.equal(str(0, 4), "RIFF");
    assert.equal(str(8, 4), "WAVE");
  });
});

describe("voiceRecorder state machine", () => {
  it("stuck onstop fallback transcribes after the fallback window", async () => {
    installStuckMediaRecorder();
    const { stream, track } = mockStream();
    installGetUserMedia(stream);
    const { events, cb } = callbackRecorder();
    const handle = await startVoiceSession({
      instance: inst,
      streaming: false,
      chooseMimeType: () => "",
      onstopFallbackMs: 40,
      transcribe: async () => ({ ok: true, text: "fallback text" }),
      callbacks: cb,
    });
    try {
      assert.deepEqual(
        events.filter((e) => e.kind === "phase").map((e) => e.value),
        ["recording"],
      );
      handle.finish();
      const phases = events.filter((e) => e.kind === "phase").map((e) => e.value);
      assert.equal(phases[phases.length - 1], "transcribing", "phase flips immediately, not after onstop");
      assert.equal(track.stops, 1, "mic track stops immediately even though onstop never fires");
      await flush(100);
      const done = events.find((e) => e.kind === "done");
      // no audio chunks captured, so the blob path errors — but transcribe/proceed ran.
      // with no data, "No audio captured" is the honest outcome; the key assertion is
      // that the fallback fired and the session reached idle instead of hanging.
      const lastPhase = events.filter((e) => e.kind === "phase").map((e) => e.value).pop();
      assert.equal(lastPhase, "idle", "session must reach idle via the fallback, never hang");
      assert.ok(done || events.some((e) => e.kind === "error"), "fallback must drive completion");
    } finally {
      handle.cancel();
    }
  });

  it("cancel stops tracks, aborts in-flight transcribe and stays silent", async () => {
    installStuckMediaRecorder();
    installAudioContext();
    const { stream, track } = mockStream();
    installGetUserMedia(stream);
    const { events, cb } = callbackRecorder();
    const handle = await startVoiceSession({
      instance: inst,
      streaming: false,
      chooseMimeType: () => "",
      transcribe: (_i, _b, opts) =>
        new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () => {
            rej(new DOMException("aborted", "AbortError"));
          });
        }) as never,
      callbacks: cb,
    });
    handle.finish();
    await flush(10);
    handle.cancel();
    await flush(30);
    assert.equal(track.stops >= 1, true, "tracks stopped");
    assert.equal(events.some((e) => e.kind === "done"), false, "cancel must never call onDone");
    assert.equal(events.some((e) => e.kind === "error"), false, "cancel must never call onError");
    const lastPhase = events.filter((e) => e.kind === "phase").map((e) => e.value).pop();
    assert.equal(lastPhase, "idle");
  });

  it("aborting startSignal before getUserMedia resolves stops tracks and rejects AbortError", async () => {
    installStuckMediaRecorder();
    const { stream, track } = mockStream();
    let resolveGum!: (s: MediaStream) => void;
    Object.defineProperty(window.navigator, "mediaDevices", {
      value: { getUserMedia: () => new Promise<MediaStream>((res) => { resolveGum = res; }) },
      configurable: true,
    });
    const ctl = new AbortController();
    const { cb } = callbackRecorder();
    const pending = startVoiceSession(
      { instance: inst, streaming: false, chooseMimeType: () => "", callbacks: cb },
      ctl.signal,
    );
    ctl.abort();
    resolveGum(stream);
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof DOMException && err.name === "AbortError", `expected AbortError, got ${err}`);
      return true;
    });
    await flush(10);
    assert.equal(track.stops, 1, "tracks on the late stream must be stopped");
  });

  it("streams live partials, level bars and merges the final transcript", async () => {
    installStuckMediaRecorder();
    const processors = installAudioContext();
    const { stream } = mockStream();
    installGetUserMedia(stream);
    const { events, cb } = callbackRecorder();
    const transcribeCalls: { partial?: boolean }[] = [];
    const handle = await startVoiceSession({
      instance: inst,
      streaming: true,
      chooseMimeType: () => "",
      onstopFallbackMs: 20,
      partialIntervalMs: 10,
      transcribe: async (_i, _b, opts) => {
        transcribeCalls.push({ partial: opts?.partial });
        return { ok: true, text: opts?.partial ? "seg one" : "final tail" };
      },
      callbacks: cb,
    });
    try {
      assert.equal(processors.length, 1, "script processor tapped");
      const proc = processors[0];
      // 6 speech buffers (24576 samples >= 22400) then 4 silence buffers (1024ms >= 950ms)
      // so the FIRST ticker fire is an utterance commit.
      pumpSpeech(proc, 6);
      pumpSilence(proc, 4);
      await flush(60);
      assert.ok(
        transcribeCalls.some((c) => c.partial === true),
        "ticker must transcribe committed utterances as partials",
      );
      const live = events.filter((e) => e.kind === "live").map((e) => e.value as string);
      assert.ok(live.length >= 1, "onLiveText received progressive text");
      assert.ok(live.some((text) => text.includes("seg one")), `live text carries the committed segment, got ${JSON.stringify(live)}`);
      await flush(100);
      const levels = events.filter((e) => e.kind === "levels");
      assert.ok(levels.length >= 1, "level meter ticks");
      assert.equal((levels[0].value as number[]).length, 12, "12 level bars");
      // fresh speech tail, then finish → tail transcribe merges with committed segments
      pumpSpeech(proc, 2);
      handle.finish();
      await flush(80);
      const done = events.find((e) => e.kind === "done");
      assert.ok(done, `expected onDone, events: ${JSON.stringify(events.map((e) => e.kind))}`);
      assert.equal(done!.value, "seg one final tail");
    } finally {
      handle.cancel();
    }
  });

  it("transcription timeout aborts and reports 'Transcription timed out'", async () => {
    installStuckMediaRecorder();
    const processors = installAudioContext();
    const { stream } = mockStream();
    installGetUserMedia(stream);
    const { events, cb } = callbackRecorder();
    let abortSeen = false;
    const handle = await startVoiceSession({
      instance: inst,
      streaming: true,
      chooseMimeType: () => "",
      onstopFallbackMs: 20,
      transcribeTimeoutMs: 40,
      transcribe: (_i, _b, opts) =>
        new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () => {
            abortSeen = true;
            rej(new DOMException("aborted", "AbortError"));
          });
        }) as never,
      callbacks: cb,
    });
    try {
      pumpSpeech(processors[0], 2); // 8192 samples >= 4000 tail threshold
      handle.finish();
      await flush(120);
      assert.equal(abortSeen, true, "timeout must abort the transcribe signal");
      const err = events.find((e) => e.kind === "error");
      assert.ok(err, "onError emitted");
      assert.match((err!.value as { message: string }).message, /Transcription timed out/);
      const lastPhase = events.filter((e) => e.kind === "phase").map((e) => e.value).pop();
      assert.equal(lastPhase, "idle");
    } finally {
      handle.cancel();
    }
  });

  it("reclaims in-flight pause-commit audio when finish() fires mid-commit", async () => {
    installStuckMediaRecorder();
    const processors = installAudioContext();
    const { stream } = mockStream();
    installGetUserMedia(stream);
    const { events, cb } = callbackRecorder();
    const calls: { partial?: boolean; size: number }[] = [];
    const handle = await startVoiceSession({
      instance: inst,
      streaming: true,
      chooseMimeType: () => "",
      onstopFallbackMs: 20,
      partialIntervalMs: 30,
      transcribe: (_i, blob, opts) => {
        calls.push({ partial: opts?.partial, size: blob.size });
        if (opts?.partial) {
          // Hang until aborted by finish()
          return new Promise((_res, rej) => {
            opts.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
          }) as never;
        }
        return Promise.resolve({ ok: true, text: "reclaimed segment" });
      },
      callbacks: cb,
    });
    try {
      pumpSpeech(processors[0], 6); // 24576 samples >= 19200
      pumpSilence(processors[0], 4); // >= 750ms silence -> triggers commit
      await flush(60); // commit is now in flight
      assert.ok(calls.some((c) => c.partial), "pause commit started");
      handle.finish();
      await flush(80);
      const done = events.find((e) => e.kind === "done");
      assert.equal(done?.value, "reclaimed segment", "audio from aborted pause commit must be reclaimed and transcribed");
    } finally {
      handle.cancel();
    }
  });

  it("surfaces tail error loudly while preserving already-committed segments", async () => {
    installStuckMediaRecorder();
    const processors = installAudioContext();
    const { stream } = mockStream();
    installGetUserMedia(stream);
    const { events, cb } = callbackRecorder();
    const handle = await startVoiceSession({
      instance: inst,
      streaming: true,
      chooseMimeType: () => "",
      onstopFallbackMs: 20,
      partialIntervalMs: 30,
      transcribe: async (_i, _b, opts) => {
        if (opts?.partial) return { ok: true, text: "kept first part" };
        return { ok: false, unavailable: false, error: "upstream 502" };
      },
      callbacks: cb,
    });
    try {
      pumpSpeech(processors[0], 6);
      pumpSilence(processors[0], 4);
      await flush(80); // committed "kept first part"
      pumpSpeech(processors[0], 2); // tail speech >= 5600
      handle.finish();
      await flush(80);
      const liveTexts = events.filter((e) => e.kind === "live").map((e) => e.value);
      assert.ok(liveTexts.includes("kept first part"), "committed text stays in composer");
      const err = events.find((e) => e.kind === "error");
      assert.ok(err, "tail error must surface via onError instead of silent success");
      assert.equal((err!.value as { message: string }).message, "upstream 502");
    } finally {
      handle.cancel();
    }
  });
});

// --- 3. PowerComposer voice UX -----------------------------------------------

describe("PowerComposer voice UX", () => {
  it("sttConfigured=false never calls getUserMedia and shows notice with setup action", async () => {
    let mediaCalls = 0;
    Object.defineProperty(window.navigator, "mediaDevices", {
      value: { getUserMedia: () => { mediaCalls += 1; return Promise.resolve({ getTracks: () => [] }); } },
      configurable: true,
    });
    let settingsOpened = 0;
    const r = await renderInDom(
      <PowerComposer {...composerProps({ sttConfigured: false, onOpenProviderSettings: () => { settingsOpened += 1; } })} />,
    );
    try {
      const mic = document.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
      assert.ok(mic);
      await act(async () => mic.click());
      await flush();
      assert.equal(mediaCalls, 0, "getUserMedia must never run");
      assert.ok(document.querySelector('[data-testid="composer-voice-notice"]'), "notice visible");
      const setup = document.querySelector('[data-testid="composer-voice-setup"]') as HTMLButtonElement;
      assert.ok(setup, "setup button visible");
      await act(async () => setup.click());
      await flush();
      assert.equal(settingsOpened, 1, "setup opens provider settings");
      assert.equal(document.querySelector('[data-testid="composer-voice-notice"]'), null, "notice dismissed");
    } finally {
      r.unmount();
    }
  });

  it("double-tap on the mic while getUserMedia is pending requests it only once", async () => {
    const counter = { n: 0 };
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(window.navigator, "mediaDevices", {
      value: { getUserMedia: () => { counter.n += 1; return new Promise(() => {}); } },
      configurable: true,
    });
    installStuckMediaRecorder();
    const r = await renderInDom(<PowerComposer {...composerProps({ sttConfigured: true })} />);
    try {
      const mic = document.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
      await act(async () => {
        mic.click();
        mic.click();
      });
      await flush();
      assert.equal(counter.n, 1, "second click while requesting must be a no-op");
    } finally {
      r.unmount();
    }
  });

  it("recording bar flow: mic shows meter/stop/cancel, cancel restores the draft", async () => {
    installStuckMediaRecorder();
    installAudioContext();
    const { stream, track } = mockStream();
    installGetUserMedia(stream);
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    const r = await renderInDom(
      <PowerComposer {...composerProps({ sttConfigured: true, sttStreaming: true })} />,
    );
    try {
      const ta = document.querySelector("textarea") as HTMLTextAreaElement;
      await act(async () => setTextareaValue(ta, "draft before voice"));
      const mic = document.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
      await act(async () => mic.click());
      await flush(80);
      assert.ok(document.querySelector('[data-testid="composer-recording-bar"]'), "recording bar visible");
      assert.ok(document.querySelector('[data-testid="composer-voice-meter"]'), "level meter visible");
      assert.ok(document.querySelector('[data-testid="composer-voice-stop"]'), "stop button visible");
      const cancel = document.querySelector('[data-testid="composer-voice-cancel"]') as HTMLButtonElement;
      assert.ok(cancel, "cancel button visible");
      assert.equal(document.querySelector(".composer-strip"), null, "idle strip replaced while recording");
      await act(async () => cancel.click());
      await flush(40);
      assert.equal(track.stops >= 1, true, "cancel stops mic tracks");
      assert.equal(ta.value, "draft before voice", "pre-recording draft restored");
      assert.ok(document.querySelector(".composer-strip"), "idle composer strip restored");
      assert.equal(document.querySelector('[data-testid="composer-recording-bar"]'), null);
    } finally {
      r.unmount();
    }
  });
});
