export function PullToRefreshIndicator({
  distance,
  armed,
  refreshing,
  threshold = 64,
}: {
  distance: number;
  armed: boolean;
  refreshing: boolean;
  threshold?: number;
}) {
  const visible = distance > 0 || refreshing;
  const height = refreshing ? 34 : Math.min(34, Math.max(0, distance * 0.55));
  const progress = Math.min(1, distance / threshold);
  return (
    <div
      aria-hidden={!refreshing}
      data-testid="pull-refresh-indicator"
      data-armed={armed ? "true" : "false"}
      data-refreshing={refreshing ? "true" : "false"}
      className="flex shrink-0 items-center justify-center overflow-hidden transition-[height,opacity] duration-150"
      style={{ height: visible ? height : 0, opacity: visible ? 1 : 0 }}
    >
      <span
        className={`h-4 w-4 rounded-full border border-subtle border-t-accent ${refreshing ? "animate-spin" : ""}`}
        style={{ transform: `rotate(${Math.round(progress * 180)}deg)`, opacity: Math.max(0.25, progress) }}
      />
    </div>
  );
}
