import type { FieldNode } from "../components/TopicField";
import type { ChatMessage } from "../types/klanker";
import { prettifyModelId } from "../providerDisplay";
import type { MissionJob } from "./missionControl";
import { jobSessionOf, jobSessionsOrderedByChat } from "./missionControl";

export { jobSessionOf, jobSessionsOrderedByChat };

const ENDED = new Set(["done", "failed", "canceled", "cancelled", "orphaned"]);
/** A result is on its way into the chat this long after the job ended. */
const LANDING_SEC = 600;

export const isOpenJob = (job: MissionJob): boolean => !ENDED.has(job.status);

export function jobNode(job: MissionJob): FieldNode {
  const state: FieldNode["state"] = job.status === "running" ? "running"
    : job.status === "done" ? "done"
      : ["failed", "orphaned"].includes(job.status) ? "failed"
        : isOpenJob(job) ? "waiting" : "idle";
  const model = String(job.turns?.filter((turn) => turn.kind === "order").at(-1)?.model || "");
  const label = [job.specialist_id, job.title, model && prettifyModelId(model)].filter(Boolean).join(" · ");
  return { id: job.id, state, label };
}

/** Jobs a chat ordered whose results it does not show yet, the finished ones
 *  of the same batch included. */
export function jobsOfChat(
  jobs: MissionJob[], session: string, messages: ChatMessage[], now = Date.now() / 1000,
): MissionJob[] {
  const landed = new Set(messages.flatMap((m) => (m.jobResults || []).map((job) => job.task_id)));
  return jobs
    .filter((job) => (job.turns || []).some((turn) => turn.kind === "order" && turn.session === session))
    .filter((job) => !landed.has(job.id))
    .filter((job) => isOpenJob(job) || (!["canceled", "cancelled"].includes(job.status)
      && now - (Number(job.updated_at) || 0) < LANDING_SEC))
    .sort((a, b) => Number(a.started_at || 0) - Number(b.started_at || 0));
}

/** Job ids this chat already shows — as a JobRows row or a landed result
 *  card. Delegation chips must not repeat them; jobs JobRows never shows
 *  keep their chips. */
export function jobIdsShownInChat(
  jobs: MissionJob[], session: string, messages: ChatMessage[], now = Date.now() / 1000,
): Set<string> {
  const shown = new Set(jobsOfChat(jobs, session, messages, now).map((job) => job.id));
  for (const message of messages) for (const result of message.jobResults || []) shown.add(result.task_id);
  return shown;
}

/** A specialist job waits for the user when one of the visible approvals
 *  carries its turn session. */
export function jobAwaitingApproval(job: MissionJob, approvals: { session?: string }[]): boolean {
  const session = jobSessionOf(job);
  return approvals.some((approval) => !!approval.session && approval.session === session);
}
