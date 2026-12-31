import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { X } from "lucide-react";
import {
  SurfaceEmpty,
  SurfaceSection,
  SurfaceShell,
  surfaceBtnClass,
  surfaceBtnPrimaryClass,
  surfaceIconBtnClass,
} from "../../components/SurfaceShell";
import { activeLang, t as tr, useI18n } from "../../i18n";
import {
  callTool,
  PluginError,
  pluginInputClass,
  pluginLabelClass,
  useAction,
  type NativePluginProps,
} from "./kit";

interface ImageProviderStatus {
  name: string;
  configured: boolean;
  required_setting?: string;
}

interface ImageArtifact {
  artifact_id: string;
  prompt?: string;
  provider?: string;
  parent_artifact_id?: string | null;
  data_url?: string;
}

interface ImageListResult {
  artifacts?: ImageArtifact[];
  providers?: ImageProviderStatus[];
}

interface ImageWriteResult {
  artifact_id?: string;
  parent_artifact_id?: string | null;
  provider?: string;
  prompt?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function artifactsOf(data: ImageListResult): ImageArtifact[] {
  return Array.isArray(data.artifacts) ? data.artifacts : [];
}

function providersOf(data: ImageListResult): ImageProviderStatus[] {
  return Array.isArray(data.providers) ? data.providers : [];
}

function imageExtension(dataUrl: string): string {
  if (dataUrl.startsWith("data:image/jpeg")) return "jpg";
  if (dataUrl.startsWith("data:image/webp")) return "webp";
  return "png";
}

function imageDownloadName(dataUrl: string): string {
  return `${activeLang() === "de" ? "bild" : "image"}.${imageExtension(dataUrl)}`;
}

export default function ImagesPanel({ bridge }: NativePluginProps) {
  useI18n();
  const [providers, setProviders] = useState<ImageProviderStatus[]>([]);
  const [artifacts, setArtifacts] = useState<ImageArtifact[]>([]);
  const [listReady, setListReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [provider, setProvider] = useState("");
  const [selected, setSelected] = useState<ImageArtifact | null>(null);
  const [editInstruction, setEditInstruction] = useState("");
  const [editProvider, setEditProvider] = useState("");
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const live = useRef(true);
  const generateAction = useAction();
  const editAction = useAction();

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<ImageListResult> => {
    const data = await callTool<ImageListResult>(bridge, "image.list", {});
    if (live.current) {
      setProviders(providersOf(data));
      setArtifacts(artifactsOf(data));
      setListReady(true);
      setLoadError("");
    }
    return data;
  }, [bridge]);

  useEffect(() => {
    let current = true;
    void load().catch((error: unknown) => {
      if (current && live.current) setLoadError(errorMessage(error));
    });
    return () => {
      current = false;
    };
  }, [load]);

  const resizePrompt = useCallback(() => {
    const field = promptRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, []);

  useEffect(() => {
    resizePrompt();
  }, [prompt, resizePrompt]);

  const configuredProviders = providers.filter((entry) => entry.configured);
  const severalProviders = configuredProviders.length > 1;
  const chosenGenerateProvider = providers.some((entry) => entry.name === provider) ? provider : "";
  const chosenEditProvider = providers.some((entry) => entry.name === editProvider) ? editProvider : "";

  const submitGenerate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = prompt;
    if (!text.trim()) return;
    void generateAction.run(async () => {
      await callTool<ImageWriteResult>(bridge, "image.generate", {
        prompt: text,
        ...(chosenGenerateProvider ? { provider: chosenGenerateProvider } : {}),
      });
      if (live.current) setPrompt("");
      await load();
    });
  };

  const promptKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  const openArtifact = (artifact: ImageArtifact, opener: HTMLElement) => {
    restoreFocusRef.current = opener;
    setEditInstruction("");
    setEditProvider(artifact.provider && providers.some((entry) => entry.name === artifact.provider) ? artifact.provider : "");
    setSelected(artifact);
  };

  const closeDialog = useCallback(() => {
    setSelected(null);
    const target = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (target?.isConnected) target.focus();
  }, []);

  const dialogOpen = selected !== null;
  useEffect(() => {
    if (!dialogOpen) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeDialog();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialogOpen, closeDialog]);

  const submitEdit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected) return;
    const artifact = selected;
    const instruction = editInstruction;
    void editAction.run(async () => {
      const result = await callTool<ImageWriteResult>(bridge, "image.edit", {
        artifact_id: artifact.artifact_id,
        prompt: instruction,
        ...(chosenEditProvider ? { provider: chosenEditProvider } : {}),
      });
      if (live.current) setEditInstruction("");
      const data = await load();
      if (!live.current) return;
      const reloadedArtifacts = artifactsOf(data);
      const replacementId = result.artifact_id || "";
      if (!replacementId) return;
      const replacement = reloadedArtifacts.find((entry) => entry.artifact_id === replacementId) ?? {
        artifact_id: replacementId,
        prompt: result.prompt ?? instruction,
        provider: result.provider ?? chosenEditProvider ?? artifact.provider,
        parent_artifact_id: result.parent_artifact_id ?? artifact.artifact_id,
      };
      const providerNames = new Set(providersOf(data).map((entry) => entry.name));
      setSelected(replacement);
      setEditInstruction("");
      setEditProvider(replacement.provider && providerNames.has(replacement.provider) ? replacement.provider : "");
    });
  };

  const missingSettings = providers.length
    ? providers.map((entry) => `${entry.name}${tr(" · missing ")}${entry.required_setting || tr("setting")}`).join("\n")
    : tr("no providers");
  const noConfiguredProvider = listReady && configuredProviders.length === 0;
  const selectedParent = selected?.parent_artifact_id
    ? artifacts.find((entry) => entry.artifact_id === selected.parent_artifact_id)
    : undefined;

  return (
    <SurfaceShell title={tr("Images")} hideTitle>
      {loadError ? <PluginError>{loadError}</PluginError> : null}
      <form className="flex flex-col gap-2" onSubmit={submitGenerate}>
        <textarea
          ref={promptRef}
          rows={2}
          required
          value={prompt}
          placeholder={tr("Describe the image…")}
          aria-label={tr("Describe the image…")}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={promptKeyDown}
          className="w-full min-w-0 resize-none overflow-hidden rounded-md border border-subtle bg-transparent px-2.5 py-2 text-[12px] text-ink-primary placeholder:text-ink-dim focus:border-strong focus:outline-none disabled:opacity-50"
        />
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {severalProviders ? (
            <select
              value={chosenGenerateProvider}
              aria-label={tr("Providers")}
              onChange={(event) => setProvider(event.target.value)}
              className={`${pluginInputClass} sm:w-52`}
            >
              <option value="">{tr("auto")}</option>
              {providers.map((entry) => (
                <option key={entry.name} value={entry.name} disabled={!entry.configured}>
                  {entry.name}{entry.configured ? "" : tr(" (not configured)")}
                </option>
              ))}
            </select>
          ) : null}
          <button type="submit" disabled={generateAction.busy} className={`${surfaceBtnPrimaryClass} justify-center sm:ml-auto`}>
            {generateAction.busy ? tr("Generating…") : tr("Generate")}
          </button>
        </div>
        <PluginError>{generateAction.error}</PluginError>
      </form>

      {noConfiguredProvider ? (
        <div className="whitespace-pre-line break-words">
          <SurfaceEmpty
            title={tr("No image service is set up yet.")}
            description={missingSettings}
            testId="images-no-provider"
          />
        </div>
      ) : null}
      <SurfaceSection label={tr("Your images")} count={artifacts.length}>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-3" data-testid="images-grid">
          {artifacts.map((artifact) => (
            <button
              key={artifact.artifact_id}
              type="button"
              aria-label={artifact.prompt || tr("Images")}
              onClick={(event) => openArtifact(artifact, event.currentTarget)}
              className="aspect-square w-full overflow-hidden rounded-lg border border-subtle bg-surface p-0 text-left transition-colors hover:border-strong focus:border-strong focus:outline-none"
            >
              {artifact.data_url ? (
                <img src={artifact.data_url} alt={artifact.prompt || ""} className="h-full w-full object-cover" />
              ) : null}
            </button>
          ))}
        </div>
        {listReady && artifacts.length === 0 ? <p className="text-[11px] text-ink-dim">{tr("no images yet")}</p> : null}
      </SurfaceSection>

      {selected ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={tr("Images")}
          className="fixed inset-0 z-50 overflow-y-auto bg-main/95"
        >
          <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-3 px-4 py-3 md:px-6">
            <div className="flex justify-end">
              <button ref={closeRef} type="button" aria-label={tr("Close")} onClick={closeDialog} className={surfaceIconBtnClass}>
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <img
              src={selected.data_url}
              alt={selected.prompt || ""}
              className="max-h-[70vh] w-full rounded-lg border border-subtle object-contain"
            />
            <div className="flex flex-col gap-2">
              <p className="whitespace-pre-wrap break-words text-[12px] text-ink-primary">{selected.prompt || ""}</p>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-md border border-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary">
                  {selected.provider || "?"}
                </span>
                {selectedParent ? (
                  <span className="min-w-0 break-words text-[11px] text-ink-dim">
                    {tr("edit of ")}{selectedParent.prompt || tr("Images")}
                  </span>
                ) : null}
              </div>
            </div>
            {selected.data_url ? (
              <div className="flex flex-wrap items-center gap-2">
                <a href={selected.data_url} download={imageDownloadName(selected.data_url)} className={surfaceBtnClass}>
                  {tr("Download")}
                </a>
              </div>
            ) : null}
            <form className="flex flex-col gap-2 border-t border-subtle pt-3" onSubmit={submitEdit}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <label className={pluginLabelClass}>
                  <span>{tr("Edit")}</span>
                  <input
                    type="text"
                    value={editInstruction}
                    placeholder={tr("Edit instruction")}
                    onChange={(event) => setEditInstruction(event.target.value)}
                    className={pluginInputClass}
                  />
                </label>
                {severalProviders ? (
                  <select
                    value={chosenEditProvider}
                    aria-label={tr("Providers")}
                    onChange={(event) => setEditProvider(event.target.value)}
                    className={`${pluginInputClass} sm:w-48`}
                  >
                    <option value="">{tr("auto")}</option>
                    {providers.map((entry) => (
                      <option key={entry.name} value={entry.name} disabled={!entry.configured}>
                        {entry.name}{entry.configured ? "" : tr(" (not configured)")}
                      </option>
                    ))}
                  </select>
                ) : null}
                <button type="submit" disabled={editAction.busy} className={`${surfaceBtnPrimaryClass} shrink-0 justify-center`}>
                  {tr("Apply edit")}
                </button>
              </div>
              <PluginError>{editAction.error}</PluginError>
            </form>
          </div>
        </div>
      ) : null}
    </SurfaceShell>
  );
}
