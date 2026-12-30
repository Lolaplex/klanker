# Orchestration

One lead per chat, workers below it, one entry layer above it. Code is the truth; this page says what belongs where and why.

## Shape

```
you
 └─ Orchestrator (home session)     starts and continues workspace chats explicitly
     └─ workspace chat = lead       one chat belongs to one workspace
         ├─ job → specialist        own session, only its brief
         └─ job → specialist  ──ask──▶ another specialist (short question)
```

- **Lead.** Every ordinary chat turn is a lead turn (`AGENTS_ORCHESTRATOR_MODE=lead`). It has all tools, does small work itself and hands out the rest.
- **External agents.** An agent over ACP (Devin, Claude Code) never sees our system prompt. `klanker.turn.prepare` sets its turn up, the relay sends the rules and the role text once per agent session, and the tool server offers `specialist_delegate` to a lead only.
- **Workspace chat.** A chat belongs to a workspace. The home turn does not sort messages into topics by itself; it uses `workspace.list`, `chat.start` and `chat.continue` (`src/klanker/workspace_tool.py`) to place work explicitly.
- **Home.** The home session is an ordinary lead session with workspace tools. A started or continued chat leaves a `[route]` card at home and runs in its own workspace chat. There is no second engine.
- **Team.** Several agents in one ordinary chat (`teams.py`). Started from the app or by the home turn (`team.start`), by a saved team or by its members. A mention hands over; the team ends when its lead names nobody.
- **Result.** A chat started from home is remembered in `relay/awaits/<session>.json`. When it ends, `chat_results.py` puts a `[result]` card at home without a model call. A home turn follows only for a follow-up step (`then`) or a failure.
- **Goal and later.** The workspace goal and "later" items are manually created missions (`auto_managed=False`). They are operator curation, not automatic grouping input for chats or jobs.
- **Job.** One delegated brief: a signed A2A message, a supervisor process, a job manifest `relay/runs/<task_id>/meta.json`, and the session `a2a-<task_id>`.

## Loop

1. The lead calls `specialist.delegate` (or `job.dispatch` without a role) and ends its turn. Nobody waits.
2. The specialist works in its own session. Model and effort come from the call, else from the specialist, else from the lead's turn.
3. When no job of that ordering chat is open any more, the host that dispatched them starts one lead turn with all results (`[job-results]`, `job_results.py`).
4. The lead checks the results against the request. If something is missing it continues the **same** job (`continue_task`): same session, same memory. Otherwise it answers.

`relay/runs/<task_id>/origin.json` marks a result that is not delivered yet. It is host-local, so exactly one computer wakes the lead, and it survives a restart. The wave count rides in that origin card, so automatic rounds are counted per ordering chat.

A job needs no mission. Old job manifests may still carry `mission_id`; they remain readable and listable, but new delegation does not create missions or use them for grouping. Delegation lifecycle events keep the `mission_id` key; it is empty unless the job was explicitly linked to an existing mission or continues a legacy mission job.

## Who may talk to whom

| | give work | ask a question | report |
|---|---|---|---|
| Lead | to any specialist | yes | to you |
| Specialist | no | another specialist, at most 3 per job, one hop | to the lead |

Work and results go through the lead only, so one place owns the plan, the cost and the answer. Questions go direct, because relaying them would cost two extra lead turns and fill the lead's context. Specialists run with `AGENTS_ORCHESTRATOR_MODE=worker`, which removes the tools for handing out work.

## Limits

Refusals are loud and tell the model what to do instead.

- `KLANKER_MAX_CHAT_JOBS` (6): open jobs per ordering chat.
- `KLANKER_MAX_JOB_ROUNDS` (5): rounds with one specialist in one job conversation.
- Teams: every `limit` messages (12) the lead checks whether to go on; after the third check it sums up. No question to you, unless a real decision is open.
- `KLANKER_MAX_LEAD_WAVES` (8): automatic lead turns in a row without a message from you.

## Staff

`specialist.list` shows role and model, so the lead can reuse. `specialist.spawn` with a known id returns the existing one (`reused: true`) and never overwrites it. New roles are for work that comes back. One-off work uses the built-in `helper`.

Built in are `helper` (one-off work), `researcher` (finds things out, changes nothing) and `reviewer` (checks results). They are introduced once per workspace; a deleted one stays deleted.

A role gets better with use. A report may end with up to three `LEARNED: ...` lines. They go into the role's `learned.md` in that workspace and into its next brief.

## Approval

Handing out a job and asking a colleague follow the mode of the chat like any other action: Auto does it, Ask requests your approval first. "Allow always" there covers the tool, not that one text. What the started turn does itself is still approved one by one, and its requests show up in the chat of the lead.
