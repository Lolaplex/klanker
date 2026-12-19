import React from "react";

/** 4-panel creative suite (klanker#309) — media.gen.image|video|3d|audio
 *  backed by agents-compute capability resolution. Unbound capabilities
 *  display honest `missing_capability` guidance — never silent fallback.
 *  Lazy-loaded only. */

export type StudioPanelKind = "image" | "video" | "3d" | "audio";

export interface CapabilityBinding {
  capability: string; // e.g. "media.gen.image"
  bound: boolean;
  engine?: string;
  install_hint?: string;
}

export interface StudioState {
  panels: Record<StudioPanelKind, CapabilityBinding>;
}

export const STUDIO_CAPABILITIES: Record<StudioPanelKind, string> = {
  image: "media.gen.image",
  video: "media.gen.video",
  "3d": "media.gen.3d",
  audio: "media.gen.audio",
};

/** Honest resolution view: unbound panels get a loud missing_capability
 *  card with the agents-compute install hint instead of a fake prompt box. */
export function resolvePanel(state: StudioState, kind: StudioPanelKind): CapabilityBinding {
  return state.panels[kind] ?? {
    capability: STUDIO_CAPABILITIES[kind],
    bound: false,
    install_hint: `capability ${STUDIO_CAPABILITIES[kind]} unbound — check agents-compute resolve`,
  };
}

function MissingCapability({ binding }: { binding: CapabilityBinding }) {
  return (
    <div
      className="flex flex-col items-start gap-1 rounded-md border border-dashed border-strong bg-main p-3"
      data-testid={`missing-${binding.capability}`}
    >
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">missing_capability</span>
      <span className="font-mono text-[11px] text-ink">{binding.capability}</span>
      <span className="text-[11px] text-ink-muted">
        {binding.install_hint ?? "no local engine bound — run `agents-compute probe` then `agents-compute resolve`"}
      </span>
    </div>
  );
}

function GenPanel({
  kind,
  binding,
  onGenerate,
}: {
  kind: StudioPanelKind;
  binding: CapabilityBinding;
  onGenerate?: (kind: StudioPanelKind, prompt: string) => void;
}) {
  const [prompt, setPrompt] = React.useState("");
  if (!binding.bound) {
    return (
      <div className="flex flex-col gap-1" data-panel={kind}>
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">
          {kind} · {binding.capability}
        </span>
        <MissingCapability binding={binding} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1" data-panel={kind}>
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">
        {kind} · {binding.capability} · {binding.engine ?? "local"}
      </span>
      <form
        className="flex gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (prompt.trim()) onGenerate?.(kind, prompt.trim());
        }}
      >
        <input
          className="flex-1 rounded-sm border border-strong bg-panel px-2 py-1 text-[11px]"
          placeholder={`${kind} prompt…`}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          data-testid={`prompt-${kind}`}
        />
        <button
          type="submit"
          className="rounded-md border border-strong px-2 py-1 text-[11px] hover:bg-panel"
          data-testid={`generate-${kind}`}
        >
          gen
        </button>
      </form>
    </div>
  );
}

export default function PluginStudio({
  state,
  onGenerate,
}: {
  state: StudioState;
  onGenerate?: (kind: StudioPanelKind, prompt: string) => void;
}) {
  const kinds: StudioPanelKind[] = ["image", "video", "3d", "audio"];
  return (
    <div className="grid h-full grid-cols-2 grid-rows-2 gap-2 overflow-y-auto p-3" data-testid="plugin-studio">
      {kinds.map((kind) => (
        <GenPanel key={kind} kind={kind} binding={resolvePanel(state, kind)} onGenerate={onGenerate} />
      ))}
    </div>
  );
}
