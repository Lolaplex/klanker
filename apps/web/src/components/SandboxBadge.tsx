import React from "react";
import { Container, TriangleAlert } from "lucide-react";

/** Wave 21A (klanker#169): sandbox-readiness status row for the workspace
 *  Sharing tab. `dockerReady` mirrors `GET /v1/host` `docker_ready`:
 *  - true  → shared guest turns run in isolated per-workspace containers
 *  - false → guest execution blocked until the owner opts in
 *  - undefined → older relay, render nothing (no misleading warning)
 *  Uses only theme CSS variables, so dark and light themes both work. */
export const SandboxBadge: React.FC<{ dockerReady?: boolean }> = ({ dockerReady }) => {
  if (dockerReady === undefined) return null;
  if (dockerReady) {
    return (
      <div
        className="flex items-start gap-2 px-2 py-1.5 border border-accent rounded-md"
        aria-label="Container sandbox ready"
      >
        <Container size={13} className="mt-0.5 shrink-0 text-ink-primary" aria-hidden />
        <div className="flex flex-col gap-0.5">
          <span className="text-[10px] uppercase tracking-wider text-ink-primary">
            Container sandbox ready
          </span>
          <span className="text-[10px] text-ink-dim">
            Shared guest turns run in isolated per-workspace containers.
          </span>
        </div>
      </div>
    );
  }
  return (
    <div
      className="flex items-start gap-2 px-2 py-1.5 border border-amber-500 rounded-md"
      aria-label="Docker unavailable — guest execution blocked until opted in"
    >
      <TriangleAlert size={13} className="mt-0.5 shrink-0 text-amber-500" aria-hidden />
      <div className="flex flex-col gap-0.5">
        <span className="text-[10px] uppercase tracking-wider text-amber-500">
          Docker unavailable — guest execution blocked until opted in
        </span>
        <span className="text-[10px] text-ink-dim">
          Shared guest turns need the container sandbox. Start the docker-socket
          sidecar, or opt into local guest execution explicitly.
        </span>
      </div>
    </div>
  );
};
