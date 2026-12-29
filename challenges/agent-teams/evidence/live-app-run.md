# agent-teams — Live In-App Verification

Verified against a real `klanker serve --no-telegram` instance running real detached `runner.loop` sessions for the lead chat (`ses_team_demo`) and two specialist child sessions (`a2a-task-ec836dc4a4b84ca5`, `a2a-task-7c8ecbee3c0b479d`), with the live `ResultDelivery` background thread waking the lead chat and recording explicit parent/child trace linkage.

## What Was Wired

- **Canonical trace emitters (`src/klanker/a2a_room.py`):** Added `team_spawn_record`, `team_handoff_record`, `team_join_record`, `record_team_event`, `record_team_spawn`, and `record_team_join` writing `agents_traces.TraceEvent(type="team", metadata=...)` to `TraceStore(traces_dir(ws, session_id))`, and refactored `TeamOrchestrator` to share the exact same builders.
- **Spawn hook (`src/klanker/delegation.py`):** `delegate_task` records `team:spawn` (explicit `parent_session_id` + `child_session_id`, `task_id`, `mission_id`, `specialist`) into both the lead session trace and the child session trace; `delegate_route` (`POST /v1/workspaces/<ws>/delegations`) forwards `origin_session`.
- **Handoff & join hook (`src/klanker/job_results.py`):** `deliver_ready` records per-child `team:handoff` (in both lead and child traces) plus one `team:join` (`exchanged`, `child_session_ids`, `wave`, `mission_ids`) into the lead trace once all jobs settle and the lead wake returns HTTP 200; canceled or silent zero-exchange runs emit no `team:join`.

## Live App Run Summary

1. Started `klanker serve --no-telegram` serving `apps/web/dist`, backed by a local OpenAI-compatible SSE stub for deterministic offline execution.
2. Sent a lead goal via `POST /v1/chat/stream` (`session: "ses_team_demo"`), then dispatched two specialist subtasks via `POST /v1/workspaces/demo/delegations` (`helper` and `reviewer` with `origin_session: "ses_team_demo"`).
3. Both specialists ran real detached `runner.loop` turns in distinct sessions (`a2a-task-ec836dc4a4b84ca5`, `a2a-task-7c8ecbee3c0b479d`, 7 real trace events each).
4. `ResultDelivery` detected both terminal jobs, woke `ses_team_demo` via `/v1/chat/stream` with `[job-results] round 1`, and recorded `team:handoff` (x2) + `team:join` (`exchanged: 2`).
5. Opened the live Web UI in Chrome (`live-app-screenshot.png`): chat timeline showed both completed specialist jobs (`helper`, `reviewer`) and the joined lead answer, with 0 console errors.

### Recorded Trace Linkage Excerpt (`TraceStore(ws.traces)`)

```json
{
  "lead_session": "ses_team_demo",
  "child_sessions": [
    "a2a-task-7c8ecbee3c0b479d",
    "a2a-task-ec836dc4a4b84ca5"
  ],
  "child_event_counts": {
    "a2a-task-7c8ecbee3c0b479d": 7,
    "a2a-task-ec836dc4a4b84ca5": 7
  },
  "lead_team_events": [
    {
      "kind": "team:spawn",
      "parent_session_id": "ses_team_demo",
      "child_session_id": "a2a-task-ec836dc4a4b84ca5",
      "specialist": "helper"
    },
    {
      "kind": "team:spawn",
      "parent_session_id": "ses_team_demo",
      "child_session_id": "a2a-task-7c8ecbee3c0b479d",
      "specialist": "reviewer"
    },
    {
      "kind": "team:handoff",
      "parent_session_id": "ses_team_demo",
      "child_session_id": "a2a-task-ec836dc4a4b84ca5",
      "specialist": "helper",
      "status": "done"
    },
    {
      "kind": "team:handoff",
      "parent_session_id": "ses_team_demo",
      "child_session_id": "a2a-task-7c8ecbee3c0b479d",
      "specialist": "reviewer",
      "status": "done"
    },
    {
      "kind": "team:join",
      "parent_session_id": "ses_team_demo",
      "child_session_id": null,
      "exchanged": 2,
      "child_session_ids": [
        "a2a-task-ec836dc4a4b84ca5",
        "a2a-task-7c8ecbee3c0b479d"
      ],
      "wave": 1
    }
  ]
}
```

## Evidence Files

- [live-app-screenshot.png](live-app-screenshot.png) — Live Klanker Chat UI showing lead prompt, both completed specialist jobs (`helper`, `reviewer`), and the joined lead response
