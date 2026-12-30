import type { KlankerInstance, UserPlaneProfile } from "../types/klanker";
import { api } from "../services/api";
import { profileUserKey, useSWR } from "../hooks/useSWR";

/** A shared task carries only the other person's display name (or uid when no
 *  name exists). Hide it until the local profile is known so the viewer never
 *  gets a noisy badge for their own work. */
export function visibleAssignee(who: string | null | undefined, profile: UserPlaneProfile | null | undefined): string {
  const clean = String(who || "").trim();
  if (!clean || !profile) return "";
  const own = new Set([profile.id, profile.display_name].map((v) => String(v || "").trim()).filter(Boolean));
  return own.has(clean) ? "" : clean;
}

export function AssigneeBadge({ instance, who, className = "" }: {
  instance?: KlankerInstance | null;
  who?: string;
  className?: string;
}) {
  const enabled = !!instance && !!String(who || "").trim();
  const profile = useSWR(
    instance ? profileUserKey(instance.id) : "",
    () => api.fetchUserProfile(instance as KlankerInstance),
    { ttlMs: 60_000, persist: "session", enabled }
  );
  const name = visibleAssignee(who, profile.data);
  if (!name) return null;
  return (
    <span
      data-testid="assignee-badge"
      title={name}
      className={`inline-flex max-w-28 shrink-0 items-center truncate rounded-full border border-subtle px-1.5 py-0.5 text-[9px] leading-none text-ink-secondary ${className}`}
    >
      {name}
    </span>
  );
}
