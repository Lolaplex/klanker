import React, { useState } from "react";
import { Folder, Plus, X } from "lucide-react";
import { isDesktopRuntime, pickFolder } from "../services/desktopApi";
import { inputClass } from "./ui/inputClass";
import { t as tr, useI18n } from "../i18n";

export interface FoldersPickerProps {
  folders: string[];
  onChange: (folders: string[]) => void;
  disabled?: boolean;
}

/** basename of a host path, tolerant of both slash styles. */
export function folderBaseName(path: string): string {
  const clean = String(path || "").replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

/** Normalize + dedupe preserving order (case-insensitive on Windows-style
 *  drive paths — the server applies the strict validation, this is only
 *  the client-side merge). */
export function mergeFolder(folders: string[], added: string): string[] {
  const clean = added.trim();
  if (!clean) return folders;
  const key = clean.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const exists = folders.some(
    (f) => f.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === key
  );
  return exists ? folders : [...folders, clean];
}

/** Antigravity-style attached-folder list (klanker#175): monochrome rows
 *  with basename + full-path subtitle, × remove, and a full-width add
 *  action — native OS picker on desktop, inline path input in the browser. */
export const FoldersPicker: React.FC<FoldersPickerProps> = ({ folders, onChange, disabled }) => {
  useI18n();
  const [manualOpen, setManualOpen] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [busy, setBusy] = useState(false);

  const addManual = () => {
    const next = mergeFolder(folders, manualPath);
    if (next !== folders) onChange(next);
    setManualPath("");
    setManualOpen(false);
  };

  const addViaPicker = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const dir = await pickFolder();
      if (dir) {
        const next = mergeFolder(folders, dir);
        if (next !== folders) onChange(next);
      } else if (!isDesktopRuntime()) {
        setManualOpen(true);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="folders-picker">
      {folders.length === 0 && (
        <p className="text-[11px] text-ink-secondary border border-dashed border-subtle rounded-md px-2.5 py-2">
          {tr("No folders attached yet — add a project or repo folder.")}
        </p>
      )}
      {folders.length > 0 && (
        <ul className="border border-subtle rounded-md divide-y divide-subtle">
          {folders.map((f) => (
            <li key={f} className="flex items-center gap-2 px-2.5 py-1.5 min-w-0" data-testid="folder-row">
              <Folder className="w-3.5 h-3.5 shrink-0 text-ink-secondary" />
              <span className="min-w-0 flex-1 truncate">
                <span className="text-ink-primary font-semibold">{folderBaseName(f)}/</span>
                <span className="block truncate text-[11px] text-ink-secondary" title={f}>{f}</span>
              </span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange(folders.filter((x) => x !== f))}
                aria-label={tr("remove folder {name}", { name: folderBaseName(f) })}
                className="shrink-0 inline-flex h-6 w-6 items-center justify-center text-ink-secondary hover:text-ink-primary disabled:opacity-50"
              >
                <X className="w-3 h-3" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {manualOpen || !isDesktopRuntime() ? (
        <div className="flex items-center gap-1">
          <input
            className={inputClass}
            value={manualPath}
            onChange={(e) => setManualPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addManual();
              }
            }}
            placeholder={tr("C:\\path\\to\\folder or /home/user/project")}
            aria-label={tr("folder path")}
            autoFocus={manualOpen}
          />
          <button
            type="button"
            onClick={addManual}
            disabled={disabled || !manualPath.trim()}
            aria-label={tr("add folder path")}
            className="shrink-0 inline-flex min-h-8 items-center px-2.5 py-1 border border-subtle rounded-md text-[11px] text-ink-secondary hover:border-strong hover:text-ink-primary hover:bg-elevated disabled:opacity-50"
          >
            {tr("add")}
          </button>
        </div>
      ) : null}

      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => {
          if (isDesktopRuntime()) void addViaPicker();
          else setManualOpen((v) => !v);
        }}
        data-testid="add-folder"
        className="inline-flex w-full items-center justify-center gap-1.5 min-h-9 px-3 py-1.5 border border-dashed border-subtle rounded-md text-ink-secondary hover:text-ink-primary hover:border-strong disabled:opacity-50"
      >
        <Plus className="w-3 h-3" /> {tr("add folder")}
      </button>
      {isDesktopRuntime() && !manualOpen && (
        <button
          type="button"
          onClick={() => setManualOpen(true)}
          className="self-start text-[11px] text-ink-secondary hover:text-ink-secondary underline underline-offset-2"
        >
          {tr("enter path manually")}
        </button>
      )}
    </div>
  );
};
