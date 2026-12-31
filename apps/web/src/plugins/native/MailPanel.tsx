import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import SurfaceShell, {
  SurfaceSection,
  surfaceBtnClass,
  surfaceBtnPrimaryClass,
  surfaceCardClass,
  surfaceIconBtnClass,
} from "../../components/SurfaceShell";
import { activeLang, t as tr, useI18n } from "../../i18n";
import { callTool, ConfirmButton, PluginError, pluginInputClass, pluginLabelClass, useAction, type NativePluginProps } from "./kit";

interface ConnectedState {
  connected?: boolean;
  address?: string;
}

interface MailContent {
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  attachments?: string[];
  text?: string;
  cut?: boolean;
}

interface DraftMail extends MailContent {
  id: string;
  subject?: string;
  date?: string;
}

interface InboxMail {
  id: string;
  from: string;
  subject?: string;
  date?: string;
  unread?: boolean;
}

interface SendResult {
  to?: string[];
  refused?: string[];
}

function knownError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("login refused")) return tr("Login refused. Check the address and the app password.");
  if (message.includes("cannot reach")) return tr("Cannot reach the mail server. Check the servers.");
  return message;
}

function when(date: string | undefined): string {
  if (!date) return "";
  const day = new Date(date);
  if (Number.isNaN(day.getTime())) return "";
  const now = new Date();
  const today = day.toDateString() === now.toDateString();
  const options: Intl.DateTimeFormatOptions = today
    ? { hour: "2-digit", minute: "2-digit" }
    : {
        day: "numeric",
        month: "short",
        ...(day.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const }),
      };
  return new Intl.DateTimeFormat(activeLang(), options).format(day);
}

function senderOf(from: string): string {
  return from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "") || from;
}

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

function MailBody({ mail }: { mail: MailContent }) {
  const attachments = (mail.attachments ?? []).join(", ");
  const rows = [
    { label: tr("From"), value: mail.from },
    { label: tr("To"), value: mail.to },
    { label: tr("Cc"), value: mail.cc },
    { label: tr("Bcc"), value: mail.bcc },
    { label: tr("Attachments"), value: attachments },
  ].filter((row): row is { label: string; value: string } => Boolean(row.value));
  return (
    <div className="space-y-2">
      {rows.length ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
          {rows.map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-ink-dim">{row.label}</dt>
              <dd className="min-w-0 break-words text-ink-secondary">{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="whitespace-pre-wrap break-words text-[12px] text-ink-primary">{mail.text ?? ""}</div>
      {mail.cut ? <p className="text-[11px] text-ink-dim">{tr("Shortened. The whole text is in your mail program.")}</p> : null}
    </div>
  );
}

function ConnectForm({ bridge, onConnected }: { bridge: NativePluginProps["bridge"]; onConnected: (address: string) => void }) {
  const action = useAction();

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const value = (name: string) => {
      const field = form.elements.namedItem(name);
      return field instanceof window.HTMLInputElement ? field.value : "";
    };
    const params = {
      address: value("address"),
      password: value("password"),
      imap: value("imap"),
      smtp: value("smtp"),
      user: value("user"),
    };
    void action.run(async () => {
      await callTool(bridge, "mail.window.connect", params);
      if (!form.isConnected) return;
      const password = form.elements.namedItem("password");
      if (password instanceof window.HTMLInputElement) password.value = "";
      onConnected(params.address);
    });
  };

  return (
    <form onSubmit={submit} className={`${surfaceCardClass} w-full max-w-md space-y-3 p-4`}>
      <div className="space-y-1">
        <h2 className="text-[13px] font-semibold text-ink-primary">{tr("Connect mailbox")}</h2>
        <p className="text-[11px] leading-relaxed text-ink-secondary">
          {tr("Use an app password, not your normal one. Gmail, GMX, WEB.DE and iCloud have it in their security settings. It stays on this computer.")}
        </p>
      </div>
      <label className={pluginLabelClass}>
        {tr("Address")}
        <input className={pluginInputClass} type="email" required autoComplete="off" name="address" autoFocus />
      </label>
      <label className={pluginLabelClass}>
        {tr("App password")}
        <input className={pluginInputClass} type="password" required autoComplete="off" name="password" />
      </label>
      <details className="rounded-md border border-subtle px-2.5 py-2">
        <summary className="cursor-pointer text-[11px] text-ink-secondary">{tr("Other servers")}</summary>
        <div className="mt-2 space-y-2">
          <label className={pluginLabelClass}>
            {tr("Incoming (IMAP)")}
            <input className={pluginInputClass} placeholder="imap.example.org" name="imap" />
          </label>
          <label className={pluginLabelClass}>
            {tr("Outgoing (SMTP)")}
            <input className={pluginInputClass} placeholder="smtp.example.org" name="smtp" />
          </label>
          <label className={pluginLabelClass}>
            {tr("User name")}
            <input className={pluginInputClass} autoComplete="off" name="user" />
          </label>
        </div>
      </details>
      <div className="flex items-center gap-2">
        <button type="submit" disabled={action.busy} className={surfaceBtnPrimaryClass}>
          {tr("Connect mailbox")}
        </button>
      </div>
      <PluginError>{action.error ? knownError(action.error) : ""}</PluginError>
    </form>
  );
}

function DraftRow({ bridge, mail, onDone }: { bridge: NativePluginProps["bridge"]; mail: DraftMail; onDone: (text: string) => void }) {
  const sendAction = useAction();
  const discardAction = useAction();
  const mounted = useMounted();
  const error = sendAction.error || discardAction.error;

  const send = () => {
    discardAction.clear();
    void sendAction.run(async () => {
      const result = await callTool<SendResult>(bridge, "mail.window.send", { draft_id: mail.id });
      const accepted = result.to ?? [];
      const refused = result.refused ?? [];
      const text = `${tr("Sent to {names}", { names: accepted.join(", ") })}${refused.length ? `. ${tr("Not accepted for {names}", { names: refused.join(", ") })}` : ""}`;
      if (mounted.current) onDone(text);
    });
  };

  const discard = () => {
    sendAction.clear();
    void discardAction.run(async () => {
      await callTool(bridge, "mail.window.discard", { draft_id: mail.id });
      if (mounted.current) onDone("");
    });
  };

  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2 text-left hover:bg-hover max-md:min-h-10 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">
          <span className="block break-words text-[12px] text-ink-primary">{mail.subject || tr("(no subject)")}</span>
          <small className="block break-words text-[11px] text-ink-dim">{mail.to ?? ""}</small>
        </span>
        <time className="shrink-0 text-[10px] text-ink-dim">{when(mail.date)}</time>
      </summary>
      <div className="space-y-3 border-t border-subtle px-3 py-2">
        <MailBody mail={mail} />
        <div className="flex flex-wrap items-center gap-1.5">
          <ConfirmButton
            label={tr("Send")}
            question={tr("Send now?")}
            onConfirm={send}
            disabled={sendAction.busy}
            className={surfaceBtnPrimaryClass}
            testId={`mail-draft-send-${mail.id}`}
          />
          <button type="button" onClick={discard} disabled={discardAction.busy} className={surfaceBtnClass} data-testid={`mail-draft-discard-${mail.id}`}>
            {tr("Discard")}
          </button>
        </div>
        <PluginError>{error ? knownError(error) : ""}</PluginError>
      </div>
    </details>
  );
}

function InboxRow({ bridge, mail }: { bridge: NativePluginProps["bridge"]; mail: InboxMail }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<MailContent | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const loadingRef = useRef(false);
  const mounted = useMounted();
  const contentId = useId();

  const load = useCallback(async () => {
    if (loaded || loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const full = await callTool<MailContent>(bridge, "mail.window.read", { mail_id: mail.id });
      if (!mounted.current) return;
      setLoaded(full);
    } catch (e) {
      if (!mounted.current) return;
      setError(e);
    } finally {
      loadingRef.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [bridge, loaded, mail.id, mounted]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded) void load();
  };

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={toggle}
        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-hover max-md:min-h-10"
        data-testid={`mail-inbox-row-${mail.id}`}
      >
        <span className={`min-w-0 flex-1 ${mail.unread ? "font-semibold" : ""}`}>
          <span className="block break-words text-[12px] text-ink-primary">{mail.subject || tr("(no subject)")}</span>
          <span className="block break-words text-[11px] text-ink-secondary">{senderOf(mail.from)}</span>
        </span>
        <time className="shrink-0 text-[10px] text-ink-dim">{when(mail.date)}</time>
      </button>
      {open ? (
        <div id={contentId} className="border-t border-subtle px-3 py-2" data-testid={`mail-read-${mail.id}`}>
          {loading ? <p className="text-[11px] text-ink-secondary">{tr("Loading mail…")}</p> : null}
          {!loading && error ? <PluginError>{knownError(error)}</PluginError> : null}
          {!loading && !error && loaded ? <MailBody mail={loaded} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function ConnectedMail({ bridge, address, onDisconnected }: { bridge: NativePluginProps["bridge"]; address: string; onDisconnected: () => void }) {
  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<DraftMail[] | null>(null);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [draftsError, setDraftsError] = useState<unknown>(null);
  const [mails, setMails] = useState<InboxMail[] | null>(null);
  const [mailsLoading, setMailsLoading] = useState(false);
  const [mailsError, setMailsError] = useState<unknown>(null);
  const [note, setNote] = useState("");
  const disconnectAction = useAction();
  const mounted = useMounted();
  const draftRun = useRef(0);
  const inboxRun = useRef(0);

  const loadDrafts = useCallback(async () => {
    const mine = ++draftRun.current;
    setDrafts(null);
    setDraftsError(null);
    setDraftsLoading(true);
    try {
      const rows = await callTool<DraftMail[]>(bridge, "mail.window.drafts");
      if (mounted.current && mine === draftRun.current) setDrafts(rows);
    } catch (e) {
      if (mounted.current && mine === draftRun.current) setDraftsError(e);
    } finally {
      if (mounted.current && mine === draftRun.current) setDraftsLoading(false);
    }
  }, [bridge, mounted]);

  const loadInbox = useCallback(async (query: string) => {
    const mine = ++inboxRun.current;
    setMails(null);
    setMailsError(null);
    setMailsLoading(true);
    try {
      const rows = await callTool<InboxMail[]>(bridge, "mail.window.inbox", { search: query });
      if (mounted.current && mine === inboxRun.current) setMails(rows);
    } catch (e) {
      if (mounted.current && mine === inboxRun.current) setMailsError(e);
    } finally {
      if (mounted.current && mine === inboxRun.current) setMailsLoading(false);
    }
  }, [bridge, mounted]);

  useEffect(() => {
    void loadDrafts();
    void loadInbox("");
  }, [loadDrafts, loadInbox]);

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void loadInbox(search);
  };

  const changeSearch = (next: string) => {
    const previous = search;
    setSearch(next);
    if (next === "" && previous !== "") void loadInbox("");
  };

  const refresh = () => {
    void loadDrafts();
    void loadInbox(search);
  };

  const disconnect = () => {
    void disconnectAction.run(async () => {
      await callTool(bridge, "mail.window.disconnect");
      if (mounted.current) onDisconnected();
    });
  };

  const draftDone = (text: string) => {
    setNote(text);
    void loadDrafts();
  };

  const toolbar = (
    <form onSubmit={submitSearch} className="min-w-0 flex-1" role="search">
      <input
        className={pluginInputClass}
        type="search"
        name="search"
        autoComplete="off"
        placeholder={tr("Search")}
        aria-label={tr("Search mails")}
        value={search}
        onChange={(event) => changeSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          void loadInbox(search);
        }}
      />
    </form>
  );

  const showDrafts = draftsLoading || draftsError !== null || Boolean(drafts?.length);
  let inboxContent: ReactNode;
  if (mailsError) inboxContent = <PluginError>{knownError(mailsError)}</PluginError>;
  else if (mailsLoading) inboxContent = <p className="text-[11px] text-ink-secondary">{tr("Loading mail…")}</p>;
  else if (mails?.length) {
    inboxContent = (
      <div className="divide-y divide-subtle overflow-hidden rounded-lg border border-subtle bg-surface">
        {mails.map((mail) => <InboxRow key={mail.id} bridge={bridge} mail={mail} />)}
      </div>
    );
  } else inboxContent = <p className="text-[11px] text-ink-secondary">{tr("No mails.")}</p>;

  return (
    <SurfaceShell hideTitle title={tr("Mail")} toolbar={toolbar}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="min-w-0 flex-1 break-words text-[11px] text-ink-secondary">{address}</span>
        <button type="button" aria-label={tr("Refresh")} onClick={refresh} className={surfaceIconBtnClass}>
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
        <ConfirmButton
          label={tr("Disconnect")}
          question={tr("Really disconnect?")}
          onConfirm={disconnect}
          disabled={disconnectAction.busy}
          testId="mail-disconnect"
        />
      </div>
      <PluginError>{disconnectAction.error ? knownError(disconnectAction.error) : ""}</PluginError>
      {note ? <p role="status" className="text-[11px] text-ink-secondary">{note}</p> : null}
      {showDrafts ? (
        <SurfaceSection label={tr("Waiting to be sent")}>
          {draftsError ? <PluginError>{knownError(draftsError)}</PluginError> : null}
          {!draftsError && draftsLoading ? <p className="text-[11px] text-ink-secondary">{tr("Loading mail…")}</p> : null}
          {!draftsError && !draftsLoading && drafts?.length ? (
            <div className="divide-y divide-subtle overflow-hidden rounded-lg border border-subtle bg-surface">
              {drafts.map((mail) => <DraftRow key={mail.id} bridge={bridge} mail={mail} onDone={draftDone} />)}
            </div>
          ) : null}
        </SurfaceSection>
      ) : null}
      <SurfaceSection label={tr("Inbox")}>{inboxContent}</SurfaceSection>
    </SurfaceShell>
  );
}

export default function MailPanel({ bridge }: NativePluginProps) {
  useI18n();
  const [booted, setBooted] = useState(false);
  const [bootError, setBootError] = useState<unknown>(null);
  const [address, setAddress] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setBooted(false);
    setBootError(null);
    void (async () => {
      try {
        const state = await callTool<ConnectedState>(bridge, "mail.window.connected");
        if (!cancelled) setAddress(state.connected ? state.address ?? "" : null);
      } catch (e) {
        if (!cancelled) setBootError(e);
      } finally {
        if (!cancelled) setBooted(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  if (!booted) {
    return (
      <SurfaceShell hideTitle title={tr("Mail")}>
        <p className="text-center text-[11px] text-ink-secondary">{tr("Loading mail…")}</p>
      </SurfaceShell>
    );
  }

  if (bootError) {
    return (
      <SurfaceShell hideTitle title={tr("Mail")}>
        <div className="flex justify-center">
          <div className={`${surfaceCardClass} w-full max-w-md p-4`}>
            <PluginError>{knownError(bootError)}</PluginError>
          </div>
        </div>
      </SurfaceShell>
    );
  }

  if (address === null) {
    return (
      <SurfaceShell hideTitle title={tr("Mail")}>
        <div className="flex justify-center">
          <ConnectForm bridge={bridge} onConnected={setAddress} />
        </div>
      </SurfaceShell>
    );
  }

  return <ConnectedMail key={address} bridge={bridge} address={address} onDisconnected={() => setAddress(null)} />;
}
