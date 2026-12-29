# agent-teams: one goal, split by a real model

`klanker serve` on a throwaway host, specialists `planner` and `critic`, lead and specialists on `anthropic/claude-haiku-4.5` through OpenRouter. No stand-in, no scripted hand-out. Time in UTC, 2026-12-29.

Goal, typed as one chat message:

> I want to move a small web app from SQLite (200 MB, users, sessions, orders) to Postgres 17. I need a step-by-step migration plan with rollback, and independently of it a risk review with the ten most likely failures and how to detect each. No web research needed. Use your team, check the results and give me one combined answer.

| Time | What happened |
| --- | --- |
| 13:28:04 | The lead looks at its team (`specialist.list`) |
| 13:28:08 | `specialist.delegate` to `planner`, session `a2a-task-005c05e6473b46b4` |
| 13:28:13 | `specialist.delegate` to `critic`, session `a2a-task-c5de8dc1a2ec471b` |
| 13:28:28 | `critic` is done |
| 13:33:21 | `planner` is done; it asked two colleagues in between |
| 13:33:22 | `team:handoff` twice, `team:join` with `exchanged: 2`; the lead is woken |
| 13:33:42 | The lead reads the planner's file and gives one answer with plan and risks |

`real-model-lead-trace.jsonl` is the lead's trace, reduced to names, times and states. `real-model-chat.png` shows the chat.

## What earlier runs of the same day showed

- The lead guessed tool and parameter names, was refused and did all work alone. Fixed in agents-harness (the rules of the lead name the parameters). This run needs that change.
- Finished jobs never reached the lead when `RELAY_SECRET` and `RELAY_WEB_TOKEN` differ: HTTP 401. Fixed in `serve_boot.local_api`.
- Two failed jobs were recorded as `team:join` with `exchanged: 2`. Fixed in `job_results.py`.
- `openai/gpt-4.1-mini` as lead did not hand out anything.

## Limits

- One passing run with one model.
- The planner also wrote a risk list although only the critic was asked. The table in the final answer follows the planner's list; from the critic it takes the key insight.
- Continuing a finished job was not needed in this run.
