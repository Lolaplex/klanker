import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { PluginBridge } from "../bridge";
import { surfaceBtnClass, surfaceBtnPrimaryClass, surfaceCardClass } from "../../components/SurfaceShell";
import { t as tr } from "../../i18n";
import { callTool, pluginInputClass, pluginLabelClass, PluginError, useAction } from "./kit";

export interface CalendarOutsideState {
  account?: boolean;
  link?: string;
}

export interface CalendarConnectionState {
  connected?: boolean;
  problem?: string | boolean;
  outside?: CalendarOutsideState;
}

export interface CalendarOpenAnswer {
  outside?: CalendarOutsideState;
  user?: string;
  password?: string;
}

export interface CalendarConnectParams {
  url: string;
  username: string;
  password: string;
}

export async function calendarTool<T>(bridge: PluginBridge, name: string, params: Record<string, unknown> = {}): Promise<T> {
  return callTool<T>(bridge, `calendar.window.${name}`, params);
}

export function calendarErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "login refused, check the user name and password") return tr("Login refused. Check the user name and password.");
  if (message.includes("home-set not found")) return tr("No calendar found at this address.");
  return message;
}

function formValue(form: HTMLFormElement, name: string): string {
  const field = form.elements.namedItem(name);
  return field && "value" in field ? String((field as { value: unknown }).value) : "";
}

export function ConnectForm({ onConnect }: { onConnect: (params: CalendarConnectParams) => Promise<void> }) {
  const action = useAction();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const url = formValue(form, "url");
    if (!url) return;
    void action.run(async () => {
      await onConnect({
        url,
        username: formValue(form, "user"),
        password: formValue(form, "password"),
      });
    });
  };
  return (
    <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
      <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink-secondary">{tr("Enter the CalDAV address of your calendar, or the address of an .ics feed to only read it. Use an app password if your provider offers one. It stays on this computer.")}</p>
      <label className={pluginLabelClass}>
        <span>{tr("Address")}</span>
        <input className={pluginInputClass} type="url" required placeholder="https://" name="url" />
      </label>
      <label className={pluginLabelClass}>
        <span>{tr("User name")}</span>
        <input className={pluginInputClass} autoComplete="off" name="user" />
      </label>
      <label className={pluginLabelClass}>
        <span>{tr("Password")}</span>
        <input className={pluginInputClass} type="password" autoComplete="off" name="password" />
      </label>
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="submit" disabled={action.busy} className={surfaceBtnPrimaryClass}>{tr("Connect calendar")}</button>
      </div>
      <PluginError>{calendarErrorText(action.error)}</PluginError>
    </form>
  );
}

export function CopyValue({ label, value }: { label: string; value: string }) {
  const input = useRef<HTMLInputElement | null>(null);
  const live = useRef(true);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    setCopied(false);
  }, [value]);
  const copy = async () => {
    input.current?.focus();
    input.current?.select();
    let done = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        done = true;
      }
    } catch {
      done = false;
    }
    if (!done && typeof document.execCommand === "function") done = document.execCommand("copy");
    if (done && live.current) setCopied(true);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1 text-[11px] text-ink-secondary">
      <span>{label}</span>
      <div className="flex min-w-0 items-center gap-1.5">
        <input
          ref={input}
          aria-label={label}
          className={pluginInputClass}
          value={value}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
        <button type="button" className={surfaceBtnClass} onClick={() => void copy()}>{copied ? tr("Copied") : tr("Copy")}</button>
      </div>
    </div>
  );
}

function LinkBox({ title, intro, children }: { title: string; intro: string; children?: ReactNode }) {
  return (
    <section className={`${surfaceCardClass} flex min-w-0 flex-col gap-3 p-3`}>
      <div className="min-w-0">
        <h2 className="break-words text-[12px] font-semibold text-ink-primary">{title}</h2>
        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink-secondary">{intro}</p>
      </div>
      {children}
    </section>
  );
}

export default function CalendarLinks({
  bridge,
  state,
  onBack,
  onOutsideChange,
  onConnectionChange,
  onConnect,
}: {
  bridge: PluginBridge;
  state: CalendarConnectionState;
  onBack: () => void;
  onOutsideChange: (outside: CalendarOutsideState | undefined) => void;
  onConnectionChange: (next: CalendarConnectionState) => void;
  onConnect: (params: CalendarConnectParams) => Promise<void>;
}) {
  const [fresh, setFresh] = useState<CalendarOpenAnswer>({});
  const live = useRef(true);
  const passwordAction = useAction();
  const linkAction = useAction();
  const disconnectAction = useAction();
  const outside = state.outside;
  const broken = Boolean(state.connected && state.problem);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const change = async (what: "password" | "link", on: boolean) => {
    const answer = await calendarTool<CalendarOpenAnswer>(bridge, "open", { what, on });
    if (!live.current) return;
    onOutsideChange(answer.outside);
    setFresh(answer);
  };

  const disconnect = async () => {
    await calendarTool<unknown>(bridge, "disconnect");
    const next = await calendarTool<CalendarConnectionState>(bridge, "connected");
    if (!live.current) return;
    onConnectionChange(next);
    setFresh({});
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="break-words text-[13px] font-semibold text-ink-primary">{tr("Connect and share")}</h1>
        <button type="button" className={surfaceBtnClass} onClick={onBack}>{tr("Back")}</button>
      </div>

      {outside ? (
        window.location.protocol !== "https:" ? (
          <LinkBox title={tr("Klanker in your other calendars")} intro={tr("Open Klanker through its internet address to do this. Other devices cannot reach this one.")} />
        ) : (
          <>
            <LinkBox title={tr("Klanker in your other calendars")} intro={tr("Add Klanker's calendar to your phone or computer as a CalDAV account. Changes go both ways.")}>
              {fresh.password ? (
                <>
                  <CopyValue label={tr("Server")} value={window.location.host} />
                  <CopyValue label={tr("User name")} value={fresh.user || ""} />
                  <CopyValue label={tr("Password")} value={fresh.password} />
                  <p className="text-[11px] leading-relaxed text-ink-secondary">{tr("You see this password only now. A new one replaces it.")}</p>
                  <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink-secondary">{tr("iPhone: Settings → Apps → Calendar → Calendar Accounts → Add Account → Other → Add CalDAV Account. Android: with the app DAVx⁵.")}</p>
                </>
              ) : outside.account ? (
                <p className="text-[11px] leading-relaxed text-ink-secondary">{tr("Access is set up. For another device, or if you lost the password, create a new one. The old one then stops working.")}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={passwordAction.busy}
                  className={outside.account ? surfaceBtnClass : surfaceBtnPrimaryClass}
                  onClick={() => void passwordAction.run(() => change("password", true))}
                >
                  {outside.account ? tr("New password") : tr("Create access")}
                </button>
                {outside.account ? (
                  <button
                    type="button"
                    disabled={passwordAction.busy}
                    className={`${surfaceBtnClass} text-danger`}
                    onClick={() => void passwordAction.run(() => change("password", false))}
                  >
                    {tr("Stop calendar access")}
                  </button>
                ) : null}
              </div>
              <PluginError>{calendarErrorText(passwordAction.error)}</PluginError>
            </LinkBox>

            <LinkBox title={tr("Link to look only")} intro={tr("Whoever has this link sees all your events here and changes nothing. It also works for Google Calendar (From URL).")}>
              {outside.link ? <CopyValue label={tr("Link to look only")} value={window.location.origin + outside.link} /> : null}
              <div className="flex flex-wrap items-center gap-1.5">
                {outside.link ? (
                  <button
                    type="button"
                    disabled={linkAction.busy}
                    className={`${surfaceBtnClass} text-danger`}
                    onClick={() => void linkAction.run(() => change("link", false))}
                  >
                    {tr("Stop calendar access")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={linkAction.busy}
                    className={surfaceBtnClass}
                    onClick={() => void linkAction.run(() => change("link", true))}
                  >
                    {tr("Create link")}
                  </button>
                )}
              </div>
              <PluginError>{calendarErrorText(linkAction.error)}</PluginError>
            </LinkBox>
          </>
        )
      ) : null}

      {state.connected ? (
        <LinkBox title={tr("Your other calendar in Klanker")} intro={broken ? tr("Its password is missing on this computer. Connect it again under “Connect and share”.") : tr("Connected.")}>
          {broken ? <ConnectForm onConnect={onConnect} /> : null}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={disconnectAction.busy}
              className={`${surfaceBtnClass} text-danger`}
              onClick={() => void disconnectAction.run(disconnect)}
            >
              {tr("Disconnect")}
            </button>
          </div>
          <PluginError>{calendarErrorText(disconnectAction.error)}</PluginError>
        </LinkBox>
      ) : (
        <LinkBox title={tr("Your other calendar in Klanker")} intro={tr("Show the calendar you already use here too. Klanker can then read it and write into it.")}>
          <ConnectForm onConnect={onConnect} />
        </LinkBox>
      )}
    </div>
  );
}
