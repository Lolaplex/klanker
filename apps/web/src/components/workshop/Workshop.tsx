import { useRef, useState, type FormEvent } from "react";
import { Hammer } from "lucide-react";
import type { KlankerInstance } from "../../types/klanker";
import type { RibbonEntry } from "../../plugins/host";
import { RibbonGlyph } from "../../plugins/mounts";
import { PluginQuestion, PluginSwitch, usePluginSwitches, type SwitchablePlugin } from "../pluginSwitches";
import { SurfaceEmpty, SurfaceSection, SurfaceShell, surfaceBtnClass, surfaceBtnPrimaryClass } from "../SurfaceShell";
import { t as tr, useI18n } from "../../i18n";

export interface WorkshopProps {
  inst: KlankerInstance | null;
  workspaceId: string;
  entries: RibbonEntry[];
  onOpen: (entry: RibbonEntry) => void;
  /** Starts a chat in which an agent builds what the text asks for. */
  onBuild: (text: string) => void;
}

const IDEAS = [
  "A habit tracker with a streak for every habit",
  "Show how full the disks of this computer are",
  "Flashcards I can add to and quiz myself with",
];

/** The workbench: say what you need, an agent builds it as a plugin. */
export function Workshop({ inst, workspaceId, entries, onOpen, onBuild }: WorkshopProps) {
  useI18n();
  const [text, setText] = useState("");
  const [target, setTarget] = useState<SwitchablePlugin | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const switches = usePluginSwitches(inst, workspaceId);
  const own = switches.rows.filter((row) => !row.packaged);

  const build = (event: FormEvent) => {
    event.preventDefault();
    const wish = text.trim();
    if (!wish) return;
    onBuild(target
      ? tr("Change my Klanker plugin {name} ({id}): {wish}", { name: target.name || target.id, id: target.id, wish })
      : tr("Build me this as a Klanker plugin: {wish}", { wish }));
    setText("");
    setTarget(null);
  };

  const change = (row: SwitchablePlugin) => {
    setTarget(row);
    field.current?.focus();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="workshop">
      <SurfaceShell title={tr("Workbench")} subtitle={tr("Build your own apps and extensions for Klanker")}>
        <form onSubmit={build} className="rounded-lg border border-strong bg-surface p-3">
          <label htmlFor="workshop-wish" className="text-[13px] font-semibold text-ink-primary">
            {target ? tr("What should change in {name}?", { name: target.name || target.id }) : tr("What do you want to build?")}
          </label>
          <textarea
            id="workshop-wish"
            ref={field}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            data-testid="workshop-wish"
            placeholder={target ? "" : tr("Describe it in your own words. Klanker builds it.")}
            className="mt-2 w-full resize-y rounded-md border border-subtle bg-transparent px-2.5 py-2 text-[13px] text-ink-primary placeholder:text-ink-dim focus:border-strong focus:outline-none max-md:text-[16px]"
          />
          {target ? null : (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {IDEAS.map((idea) => (
                <button key={idea} type="button" onClick={() => setText(tr(idea))} className="rounded-full border border-subtle px-2.5 py-1 text-left text-[11px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary max-md:py-2">
                  {tr(idea)}
                </button>
              ))}
            </div>
          )}
          <div className="mt-3 flex justify-end gap-1.5">
            {target ? <button type="button" onClick={() => setTarget(null)} className={surfaceBtnClass}>{tr("Cancel")}</button> : null}
            <button type="submit" disabled={!text.trim()} data-testid="workshop-build" className={surfaceBtnPrimaryClass}>
              <Hammer className="h-3.5 w-3.5" />
              {tr(target ? "Change it" : "Build it")}
            </button>
          </div>
        </form>

        <SurfaceSection label={tr("Your own")} count={own.length}>
          {own.length ? (
            <ul className="flex flex-col gap-1.5">
              {own.map((row) => {
                const entry = row.enabled ? entries.find((e) => e.pluginId === row.id) : undefined;
                return (
                  <li key={row.id} data-testid={`workshop-plugin-${row.id}`} className="rounded-lg border border-subtle bg-surface/60 px-3 py-2">
                    <div className="flex min-h-9 flex-wrap items-center gap-2">
                      <RibbonGlyph icon={row.icon ? { kind: "symbol", value: row.icon } : undefined} className="h-4 w-4 shrink-0 text-ink-secondary" />
                      <span className="min-w-[72px] flex-1 truncate text-[12px] font-medium text-ink-primary">{row.name || row.id}</span>
                      {entry ? <button type="button" onClick={() => onOpen(entry)} className={surfaceBtnClass}>{tr("Open")}</button> : null}
                      <button type="button" onClick={() => change(row)} className={surfaceBtnClass}>{tr("Change")}</button>
                      <PluginSwitch row={row} switches={switches} />
                    </div>
                    <PluginQuestion row={row} switches={switches} />
                  </li>
                );
              })}
            </ul>
          ) : (
            <SurfaceEmpty icon={<Hammer className="h-5 w-5" />} title={tr("Nothing built yet")} description={tr("What you have built appears here. You switch it on yourself.")} />
          )}
          {switches.error ? <p role="alert" className="text-[11px] text-danger">{switches.error}</p> : null}
        </SurfaceSection>
      </SurfaceShell>
    </div>
  );
}

export default Workshop;
