/** builtin.probe — the plugin host's own instrument (L0 shadow-wc).
 *  Exercises the AppBridge end to end: local-ui state pile read/write,
 *  synced-store scope, and stream.subscribe. Plain DOM, no framework —
 *  proof the mount path works before real plugins land on it. */
const TAG = "klanker-probe";

class KlankerProbe extends HTMLElement {
  constructor() {
    super();
    this._bridge = null;
    this._streamOff = null;
    this._events = 0;
  }

  setBridge(bridge) {
    this._bridge = bridge;
    if (this.isConnected) this._wire();
  }

  connectedCallback() {
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
      this._root.innerHTML = `
        <style>
          :host { display: block; height: 100%; font: 12px/1.5 ui-monospace, monospace; color: var(--ink-secondary, #9aa); }
          .wrap { padding: 16px; display: grid; gap: 12px; }
          h1 { font-size: 13px; margin: 0; }
          .row { display: flex; align-items: center; gap: 8px; }
          button { font: inherit; padding: 4px 10px; border: 1px solid currentColor; background: transparent; color: inherit; border-radius: 6px; cursor: pointer; }
          .kv { opacity: 0.8; }
        </style>
        <div class="wrap">
          <h1>Plugin host probe</h1>
          <div class="row"><button data-act="inc">local count +1</button><span class="kv" data-k="local">…</span></div>
          <div class="row"><button data-act="sync">synced ping</button><span class="kv" data-k="sync">…</span></div>
          <div class="row"><span>ui-state frames:</span><span class="kv" data-k="frames">0</span></div>
          <div class="row"><span class="kv" data-k="status">bridge pending</span></div>
        </div>`;
      this._root.querySelector('[data-act="inc"]').addEventListener("click", () => this._bump());
      this._root.querySelector('[data-act="sync"]').addEventListener("click", () => this._ping());
    }
    if (this._bridge) this._wire();
  }

  disconnectedCallback() {
    this._streamOff?.();
    this._streamOff = null;
  }

  _set(k, v) {
    const el = this._root.querySelector(`[data-k="${k}"]`);
    if (el) el.textContent = String(v);
  }

  async _wire() {
    this._set("status", "bridge live");
    try {
      const row = await this._bridge.state.get("dev:probe.count");
      this._set("local", `count = ${row.value ?? 0} (rev ${row.rev})`);
      this._count = Number(row.value ?? 0);
    } catch (e) { this._set("local", `state.get: ${e.message}`); }
    if (!this._streamOff) {
      this._streamOff = this._bridge.stream.subscribe(["ui-state"], () => {
        this._events += 1;
        this._set("frames", this._events);
      });
    }
  }

  async _bump() {
    try {
      this._count = (this._count || 0) + 1;
      const res = await this._bridge.state.set("dev:probe.count", this._count);
      this._set("local", `count = ${this._count} (rev ${res.rev})`);
    } catch (e) { this._set("local", `state.set: ${e.message}`); }
  }

  async _ping() {
    try {
      const res = await this._bridge.synced.set("plugins:probe.ping", { ts: Date.now() });
      this._set("sync", `ok rev ${res.rev}`);
    } catch (e) { this._set("sync", `synced.set: ${e.message}`); }
  }
}

if (!customElements.get(TAG)) customElements.define(TAG, KlankerProbe);
