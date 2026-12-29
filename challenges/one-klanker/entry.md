---
name: one-klanker
area: brain
needs: []
accept: one message to the Klanker chat starts work in the right workspace without a topic, two agents of a team exchange messages in one visible chat, and every chat that waits for the person shows it in its row, its workspace and the bell
surface: any
status: open
evidence: D
provenance: owner discussion 2026-12-29
---

# one-klanker

One mode instead of two, one layer instead of three. Today there are chat mode
and orchestrator mode, and below them workspaces, topics and specialists. On
the measured computer all 14 topics had been created by themselves, six had no
chat, and no specialist had learned anything.

## Target

```
Klanker                one lasting chat, knows all your own workspaces
Needs you (2)          only there when something waits
+ New chat
Workspace A
  Later (3)            lines to read, change, start or delete
  chat                 working / needs you / done
    helper             visible while it works
  team chat            several agents in one conversation
  Agents               only when the workspace has some
Workspace B
```

- **Klanker chat.** One per person. It answers small things itself, continues
  or starts chats in workspaces, writes down what is for later, and reports
  results in one or two lines. The work itself is in the other chats. It asks
  "a new workspace or in this one?" when it is unsure. There is no router in
  front of it any more: the model decides with tools. It is never empty: old
  parts are summarised for the model, on screen everything stays. With every
  message it also gets the current state of all workspaces and running work.
  It belongs to no workspace. Today it is stored in the home workspace, or in
  the first one of the list, so sharing or deleting that one would take it
  along. It moves to a private place that cannot be shared.
- **Workspace.** The only layer. Not everything needs one.
- **Chat.** Works alone or starts helpers. Can be opened by hand.
- **Helper.** No name, no face, no memory. Made for one job, visible below its
  chat while it works. Researcher and reviewer are ways to brief a helper.
- **Agent.** A lasting colleague with a name, a face, instructions, a model,
  its own chat and notes on what it learned. Exists only because the person
  made it or accepted a proposal of Klanker. Belongs to one workspace; it can
  be copied to another one, without its notes.
- **Team.** A saved group of agents with a lead and one line on how they work.
  Starting it opens a chat in which everybody reads everything and agents
  address each other by name.

## Who may read what

| | Klanker chat | chat, agent, team in an own workspace | in a shared workspace |
| --- | --- | --- | --- |
| this workspace: files, chats, memory | all own ones | yes | yes |
| other workspaces | yes | no | no |
| the person's own memory | yes | yes | no |

A chat that needs something from elsewhere gets it in the brief from Klanker.
A brief for a shared workspace is shown to the person before it is sent,
because everybody there can read it.

## What waits for you

One state per chat, computed in one place: `working`, `needs you`, `done`
(not read yet), `idle`. A workspace shows the most urgent one of its chats.

`needs you` means: an open approval, a question to the person, a failed job, a
used-up quota or budget, a team that reached its limit. Each of these is one
entry, and answering it anywhere removes it everywhere. The row in the
sidebar, the bell and the push message are three views of the same entry.
Every kind has its own buttons: allow or refuse, answer, try again, raise the
limit. Approve and reject for everything, as today, say nothing for a question.
Today the list behind the bell is filled by used-up budgets only, approvals
are notifications next to it.

## Turns only on own devices

In a shared workspace every member runs turns on their own devices. Files and
chats are shared, computers are not. A member without an own computer or
server can read and write, but not start an agent.

Goes away: the guest modes, the container for guests, guest rules for
providers, the badge and the settings for it, and the lock switch for own
workspaces. **Stays, without a switch:** in a shared workspace a turn may not
leave the folder of the workspace. The texts there come from other people, and
one of them could otherwise make your agent read your private files. This is
the check in the harness and the terminal (`AGENTS_WORKDIR_LOCK`). It looks at
the paths of a command and is no sandbox, a script can get around it. So
commands in a shared workspace also ask first unless the member allows them.

## Limits of a team

- One agent speaks at a time. The lead decides who, or an agent names the next.
- After 12 messages without the person the team stops and asks. The number is
  a setting of the team.
- A quota or budget that is used up stops the whole team.
- Two agents never write to the same files at once; writing goes through the
  lead or through separate work folders, as with chats on a repository.

## Steps

Each step is one pull request that can be used on its own.

1. **States.** One function computes the state of a chat; sidebar, bell and
   push use it. Approvals, questions, failures and quotas become entries of
   the one list, with buttons that fit. The entries are written where the
   thing happens: approvals and questions in `agents-relay`, which already
   writes the notification for them, budgets in `agents-harness`. The store
   (`needsyou_store`) has the kinds already. Nothing is removed yet.
2. **Reading.** Search in the Klanker chat covers all own workspaces, the open
   one first. A chat finds only its own workspace and the person's memory.
   Test: a word that exists only in workspace B is found from Klanker and not
   from a chat in A; a shared workspace finds nothing personal.
3. **One mode.** First the existing data is carried over (see below) and
   checked on a copy of a real host: every topic chat and every note of a
   specialist is still reachable. Then the new sidebar, Klanker chat on top. Klanker gets tools to list
   workspaces, start and continue chats, and to write down "later". Router,
   distiller, topic pages and the mode switch go
   (`mission_router`, `mission_distiller`, `workspace_router`,
   `staged_topics`, most of `mission_http`).
4. **Helpers and agents.** Helpers appear below their chat; look in, write to
   them, stop them. The specialist page becomes the agent section of a
   workspace.
5. **Teams.** An ordinary chat with several speakers, stored and synced like
   every other one. The `conversation` key does this for group chats with
   several people already. `a2a_room` cannot be the base: it knows pairs only
   and keeps the thread in memory. First two agents, with the cost per message
   measured and written down here, then more. Make a team, start it, stop it.
6. **Own devices.** Remove running for guests and the lock switch. Does not
   depend on 3 to 5.

## Existing data

Nothing is deleted. The chat of a topic stays where it is, its goal and
decisions are kept as its summary. A topic without a chat becomes a line under
"later". Specialists the person made become agents with their notes; the three
built-in ones disappear from view. A device with an older version keeps
working on the same data until it is updated.

## Acceptance

With a real model, on two computers:

1. Four messages to Klanker: a small question, work for workspace A, something
   for later, something new. Answered, started in A, written down, asked.
2. A team of two agents solves one task in one chat, each reads the other's
   messages, and it stops at its limit.
3. The lines under "later" can be opened, started and deleted by hand.
4. A chat waits for an approval. Row, workspace, bell and phone show it; the
   answer on the phone clears all of them.
5. A guest starts a turn in a shared workspace: it runs on the guest's
   computer, and nothing runs on the owner's.

It fails if work lands in the wrong workspace without a question, if a team
runs on without a limit, or if any place still shows a cleared entry.

## Notes

Replaces the topic part of `docs/ORCHESTRATION.md`; that page is rewritten in
step 3. Job results, follow-up rounds, limits, approvals and schedules stay as
they are. Workspaces are not renamed.
