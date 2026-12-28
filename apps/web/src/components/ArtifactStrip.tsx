import { AlertTriangle, Download, File, FileAudio, FileText, FileVideo, RefreshCw } from "lucide-react";
import React, { useEffect, useState } from "react";
import { humanSize, isImageArtifact } from "../artifacts";
import { artifactUrl, fetchArtifact } from "../services/api";
import type { ArtifactRef, KlankerInstance } from "../types/klanker";

/**
 * Assistant artifact strip (klanker#219 W25-06): inline image previews with
 * loud error states, compact file chips for everything else. Blobs load
 * through authenticated fetch — an <img>/<a> tag cannot carry the desktop
 * bearer secret, and cookies only cover the same-origin web case.
 */

type LoadState = "loading" | "ok" | "error";

function useArtifactBlob(
  instance: KlankerInstance,
  ref: ArtifactRef,
  retryTick: number
): { state: LoadState; objectUrl: string | null; error: string } {
  const [state, setState] = useState<LoadState>("loading");
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!artifactUrl(instance, ref)) {
      setState("error");
      setError("not a relay artifact route");
      return;
    }
    let dead = false;
    let url: string | null = null;
    setState("loading");
    setError("");
    setObjectUrl(null);
    void fetchArtifact(instance, ref)
      .then(async (res) => {
        const blob = await res.blob();
        if (dead) return;
        url = URL.createObjectURL(blob);
        setObjectUrl(url);
        setState("ok");
      })
      .catch((e) => {
        if (dead) return;
        setError(e instanceof Error ? e.message : String(e ?? "load failed"));
        setState("error");
      });
    return () => {
      dead = true;
      if (url) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance.id, ref.id, ref.url, retryTick]);
  return { state, objectUrl, error };
}

/** Authenticated download: fetch blob, hand it to an anchor. Never a raw
 *  href — the bearer secret cannot ride a plain navigation. */
async function downloadArtifactFile(instance: KlankerInstance, ref: ArtifactRef): Promise<void> {
  const res = await fetchArtifact(instance, ref, { download: true });
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = ref.name || "artifact";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

function DownloadButton({ instance, artifactRef }: { instance: KlankerInstance; artifactRef: ArtifactRef }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const onClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    setFailed(false);
    void downloadArtifactFile(instance, artifactRef)
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={failed ? "Download failed — click to retry" : `Download ${artifactRef.name}`}
      aria-label={`Download ${artifactRef.name}`}
      data-testid="artifact-download"
      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-subtle text-ink-dim hover:bg-hover hover:text-ink-primary disabled:opacity-40 ${failed ? "!border-danger/50 text-danger" : ""}`}
    >
      <Download className={`h-3 w-3 ${busy ? "animate-pulse" : ""}`} />
    </button>
  );
}

/** Loud inline error box — a broken artifact NEVER degrades to a silent
 *  empty image frame. */
function ArtifactError({ artifactRef, detail, onRetry }: { artifactRef: ArtifactRef; detail: string; onRetry: () => void }) {
  return (
    <div
      data-testid="artifact-error"
      className="flex max-w-full items-center gap-2 rounded-md border border-danger/50 bg-main px-2.5 py-2 text-[11px] text-danger"
    >
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={detail}>
        Artifact unavailable: {artifactRef.name}
      </span>
      <button
        type="button"
        onClick={onRetry}
        title="Retry loading the artifact"
        aria-label={`Retry ${artifactRef.name}`}
        data-testid="artifact-retry"
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-subtle text-ink-dim hover:bg-hover hover:text-ink-primary"
      >
        <RefreshCw className="h-3 w-3" />
      </button>
    </div>
  );
}

function ImageArtifact({ instance, artifactRef }: { instance: KlankerInstance; artifactRef: ArtifactRef }) {
  const [retryTick, setRetryTick] = useState(0);
  const { state, objectUrl, error } = useArtifactBlob(instance, artifactRef, retryTick);

  if (state === "error") {
    return (
      <div className="flex items-center gap-1.5">
        <ArtifactError artifactRef={artifactRef} detail={error} onRetry={() => setRetryTick((n) => n + 1)} />
        <DownloadButton instance={instance} artifactRef={artifactRef} />
      </div>
    );
  }
  return (
    <figure className="m-0 flex max-w-full flex-col gap-1" data-testid="artifact-image">
      <button
        type="button"
        disabled={state !== "ok" || !objectUrl}
        onClick={() => objectUrl && window.open(objectUrl, "_blank", "noopener")}
        title={state === "ok" ? `Open ${artifactRef.name} in a new tab` : artifactRef.name}
        className="block max-w-full cursor-zoom-in rounded-md border border-subtle bg-main p-0.5 disabled:cursor-wait"
      >
        {state === "ok" && objectUrl ? (
          <img
            src={objectUrl}
            alt={artifactRef.name}
            loading="lazy"
            className="block max-h-64 max-w-full rounded object-contain sm:max-h-80"
            // The blob already came from an authenticated fetch — a load
            // failure here means a corrupt payload, never silent chrome.
            onError={(e) => {
              const host = (e.target as HTMLImageElement).closest("[data-testid='artifact-image']");
              if (host) host.setAttribute("data-img-error", "1");
            }}
          />
        ) : (
          <span className="flex h-16 w-40 items-center justify-center text-[10px] text-ink-dim animate-pulse">loading…</span>
        )}
      </button>
      <figcaption className="flex items-center gap-1.5 px-0.5 text-[10px] text-ink-dim">
        <span className="min-w-0 truncate">{artifactRef.name}</span>
        {humanSize(artifactRef.size) ? <span className="shrink-0 text-ink-muted">{humanSize(artifactRef.size)}</span> : null}
        <DownloadButton instance={instance} artifactRef={artifactRef} />
      </figcaption>
    </figure>
  );
}

function fileIcon(ref: ArtifactRef): React.ReactNode {
  const kind = (ref.kind || "").toLowerCase();
  const mime = (ref.mime || "").toLowerCase();
  if (kind === "video" || mime.startsWith("video/")) return <FileVideo className="h-3.5 w-3.5 shrink-0" />;
  if (kind === "audio" || mime.startsWith("audio/")) return <FileAudio className="h-3.5 w-3.5 shrink-0" />;
  if (kind === "pdf" || mime === "application/pdf") return <FileText className="h-3.5 w-3.5 shrink-0" />;
  return <File className="h-3.5 w-3.5 shrink-0" />;
}

function FileArtifact({ instance, artifactRef }: { instance: KlankerInstance; artifactRef: ArtifactRef }) {
  const unroutable = !artifactUrl(instance, artifactRef);
  if (unroutable) {
    return <ArtifactError artifactRef={artifactRef} detail="not a relay artifact route" onRetry={() => undefined} />;
  }
  return (
    <div
      data-testid="artifact-file"
      className="inline-flex max-w-full items-center gap-2 rounded-md border border-subtle bg-main px-2 py-1.5 text-[11px] text-ink-secondary"
    >
      {fileIcon(artifactRef)}
      <span className="min-w-0 truncate" title={artifactRef.name}>
        {artifactRef.name}
      </span>
      {humanSize(artifactRef.size) ? <span className="shrink-0 text-[10px] text-ink-muted">{humanSize(artifactRef.size)}</span> : null}
      <DownloadButton instance={instance} artifactRef={artifactRef} />
    </div>
  );
}

/** Plain rows, for a list of many files: no picture is loaded. */
export function FileList({ instance, files }: { instance: KlankerInstance; files: ArtifactRef[] }) {
  return (
    <div className="flex flex-col items-start gap-1.5">
      {files.map((ref) => <FileArtifact key={ref.id} instance={instance} artifactRef={ref} />)}
    </div>
  );
}

export function ArtifactStrip({ instance, artifacts }: { instance: KlankerInstance; artifacts: ArtifactRef[] }) {
  const list = (artifacts || []).filter((r) => r && r.id && r.name);
  if (!list.length) return null;
  return (
    <div data-testid="artifact-strip" className="mt-2 flex max-w-full flex-wrap items-start gap-2 overflow-hidden">
      {list.map((ref) =>
        isImageArtifact(ref) ? (
          <ImageArtifact key={ref.id} instance={instance} artifactRef={ref} />
        ) : (
          <FileArtifact key={ref.id} instance={instance} artifactRef={ref} />
        )
      )}
    </div>
  );
}
