import { lazy, Suspense, useState } from "react";
import { t as tr } from "../i18n";
import { Bell } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { AdaptivePopover, useIsNarrowMobile } from "./ui/AdaptivePopover";
import { useNeedsYouQueue, type NeedsYouQueueController } from "../hooks/useNeedsYouQueue";
import { NeedsYouQueue } from "./NeedsYouPanel";
import { NotificationCenterBody, type NotificationCenterProps } from "./NotificationCenter";

const PlannedList = lazy(() => import("./PlannedList"));

const bellBtn =
  "relative inline-flex h-11 min-h-[44px] w-11 min-w-[44px] items-center justify-center gap-1 rounded-full border border-transparent bg-transparent text-[11px] font-mono text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary md:h-8 md:min-h-0 md:w-8 md:min-w-8 md:rounded-md md:border-subtle md:px-2 md:hover:border-strong";

export type AttentionTab = "action" | "activity" | "planned";

export interface AttentionCenterProps extends NotificationCenterProps {
  instance: KlankerInstance;
  queue?: NeedsYouQueueController;
  onOpenChat?: (workspace: string, session: string, persona?: string) => void;
  onOpenMobilePage?: () => void;
  mobilePageOpen?: boolean;
}

export interface AttentionCenterContentProps extends NotificationCenterProps {
  instance: KlankerInstance;
  queue: NeedsYouQueueController;
  onOpenChat?: (workspace: string, session: string, persona?: string) => void;
  close?: () => void;
  fullHeight?: boolean;
  initialTab?: AttentionTab;
}

/** Tab bar plus the three panels, shared by the popover presentation and the
 *  full-screen mobile page. `fullHeight` swaps the popover's height caps for
 *  flex-fill sizing so each panel owns exactly one scroll container. */
export function AttentionCenterContent({
  instance,
  queue,
  onOpenChat,
  close = () => {},
  fullHeight = false,
  initialTab = "action",
  ...notifications
}: AttentionCenterContentProps) {
  const [tab, setTab] = useState<AttentionTab>(initialTab);
  const urgentCount = queue.openItems.length;
  const unreadCount = notifications.unreadCount;

  const tabButton = (id: AttentionTab, label: string, count: number, urgent = false) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={tab === id}
      data-testid={`attention-tab-${id === "action" ? "action-required" : id}`}
      onClick={() => setTab(id)}
      className={`flex min-h-11 flex-1 items-center justify-center gap-1.5 border-b-2 px-2 text-[10px] font-medium uppercase tracking-wider transition-colors md:min-h-9 ${
        tab === id
          ? "border-accent text-ink-primary"
          : "border-transparent text-ink-muted hover:text-ink-primary"
      }`}
    >
      <span className="truncate">{label}</span>
      {count > 0 ? (
        <span
          data-testid={`attention-tab-${id}-count`}
          className={`min-w-4 rounded-full px-1 text-center text-[9px] leading-3 ${
            urgent ? "bg-warn text-accent-ink" : "bg-accent text-accent-ink"
          }`}
        >
          {count > 99 ? "99+" : count}
        </span>
      ) : null}
    </button>
  );

  return (
    <div className={fullHeight ? "flex min-h-0 flex-1 flex-col" : "flex min-h-0 flex-col"} data-testid="attention-center">
      <div className="flex shrink-0 border-b border-subtle" role="tablist" aria-label="Attention sections">
        {tabButton("action", tr("Action required"), urgentCount, true)}
        {tabButton("activity", tr("Activity"), unreadCount)}
        {tabButton("planned", tr("Planned"), 0)}
      </div>
      {tab === "action" ? (
        <div
          role="tabpanel"
          aria-label="Action Required"
          data-testid="attention-action-panel"
          className={fullHeight ? "min-h-0 flex-1 overflow-y-auto overscroll-y-contain" : undefined}
        >
          <NeedsYouQueue
            queue={queue}
            onOpenChat={onOpenChat ? (...target) => { close(); onOpenChat(...target); } : undefined}
          />
        </div>
      ) : tab === "planned" ? (
        <div
          role="tabpanel"
          aria-label={tr("Planned")}
          data-testid="attention-planned-panel"
          className={fullHeight ? "flex min-h-0 flex-1 flex-col" : undefined}
        >
          <Suspense fallback={null}><PlannedList instance={instance} fullHeight={fullHeight} /></Suspense>
        </div>
      ) : (
        <div
          role="tabpanel"
          aria-label="Activity"
          data-testid="attention-activity-panel"
          className={fullHeight ? "flex min-h-0 flex-1 flex-col" : undefined}
        >
          <NotificationCenterBody {...notifications} closePopover={close} fullHeight={fullHeight} />
        </div>
      )}
    </div>
  );
}

type AttentionCenterSurfaceProps = AttentionCenterProps & { queue: NeedsYouQueueController };

function AttentionCenterSurface({ instance, queue, onOpenChat, onOpenMobilePage, mobilePageOpen = false, ...notifications }: AttentionCenterSurfaceProps) {
  const [open, setOpen] = useState(false);
  const narrowMobile = useIsNarrowMobile();
  const urgentCount = queue.openItems.length;
  const unreadCount = notifications.unreadCount;
  const totalCount = urgentCount + unreadCount;

  const bellIcon = (
    <>
      <Bell className="h-5 w-5 md:h-3.5 md:w-3.5" />
      {totalCount > 0 ? (
        <span
          data-testid="attention-badge"
          aria-label={`${totalCount} attention items`}
          className={`absolute right-0.5 top-0.5 min-w-4 rounded-full border border-strong px-1 py-px text-center text-[9px] leading-3 text-accent-ink ${urgentCount > 0 ? "bg-warn" : "bg-accent"}`}
        >
          {totalCount > 99 ? "99+" : totalCount}
        </span>
      ) : null}
      {urgentCount > 0 ? (
        <span
          data-testid="attention-urgent-count"
          aria-label={`${urgentCount} items need you`}
          className="sr-only"
        >
          {urgentCount > 99 ? "99+" : urgentCount}
        </span>
      ) : null}
    </>
  );

  if (onOpenMobilePage && narrowMobile) {
    return (
      <button
        type="button"
        aria-label="Attention center"
        aria-expanded={mobilePageOpen}
        data-testid="attention-bell"
        onClick={onOpenMobilePage}
        className={`${bellBtn} ${mobilePageOpen ? "bg-hover text-ink-primary" : ""}`}
      >
        {bellIcon}
      </button>
    );
  }

  return (
    <AdaptivePopover
      open={open}
      onOpenChange={setOpen}
      title="Attention"
      widthClass="w-96 sm:w-[28rem]"
      trigger={
        <button type="button" aria-label="Attention center" data-testid="attention-bell" className={bellBtn}>
          {bellIcon}
        </button>
      }
    >
      {({ close }) => (
        <AttentionCenterContent
          instance={instance}
          queue={queue}
          onOpenChat={onOpenChat}
          close={close}
          {...notifications}
        />
      )}
    </AdaptivePopover>
  );
}

function AttentionCenterWithOwnQueue(props: AttentionCenterProps) {
  const queue = useNeedsYouQueue(props.instance);
  return <AttentionCenterSurface {...props} queue={queue} />;
}

/** One shell attention entry point: Action Required is the decision queue,
 *  Activity is the passive notification feed,
 *  Planned is what will come. They share this single Bell so
 *  the topbar carries one attention mental model instead of two adjacent
 *  badge machines. */
export function AttentionCenter(props: AttentionCenterProps) {
  if (props.queue) return <AttentionCenterSurface {...props} queue={props.queue} />;
  return <AttentionCenterWithOwnQueue {...props} />;
}

export default AttentionCenter;
