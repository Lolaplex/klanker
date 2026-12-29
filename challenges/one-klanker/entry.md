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

Klanker is a surface, not a chat. It fills the window, the sidebar folds away.

```
[=]  Klanker                                     bell  settings
+-- Website -----------+  +-- Taxes --------------+
| 2 working            |  | needs you             |
| Start page: 3 of 5   |  | "Receipt A or B?"     |
| Later: 4             |  | [A] [B] [Answer]      |
+----------------------+  +-----------------------+
+-- App ---------------+  +-- General ------------+
| done: PR is open     |  | nothing open          |
+----------------------+  +-----------------------+
 -> Website: started    -> Taxes: written down
[ Tell Klanker anything                    to: auto v ]
```

- **Tile.** One per workspace: what runs, what waits for the person with its
  buttons, what got done, how much is in "Later". The person picks the tiles
  and their order, and they do not jump around. A workspace without a tile
  that needs the person shows up at the end until that is settled. The text
  comes from states and from one line every chat writes when a turn ends, so
  looking at the page costs no model call.
- **One input for everything.** One message may hold orders for several
  workspaces. Klanker splits it, and chips show at once what went where. A tap
  on a chip moves it to another workspace: the work stops there and starts in
  the right one. `to:` sets the target before sending.
- **Open a tile.** It grows on the same page and shows its chats, helpers,
  agents and "Later". Several can be open side by side on a wide screen, one on
  a phone. The input then goes to the one last touched, and says so.
- **Answers.** Results land on the tile. Klanker's own short answers stand
  above the input. The history can be opened and is never deleted.
- **Klanker hands out, it does not work itself.** It answers small questions,
  everything longer becomes a chat, in "General" when it fits nowhere. So it is
  free again after seconds and several workspaces work at the same time. It
  asks "a new workspace or in this one?" when it is unsure. No router in front:
  the model decides with tools and gets the state of all workspaces each time.
- **Private.** Klanker belongs to no workspace. Today its chat is stored in the
  home workspace, or in the first of the list, and sharing or deleting that one
  would take it along. It moves to a place that cannot be shared.
- **Look.** Like a good Mac program on every system: large calm surfaces, depth
  instead of lines, movement that starts where the finger is, light and dark.
  Own CSS, no library. The first load is 4 KB below its limit, so the surface
  is loaded separately. Reduced motion and slow computers get it without blur.

The parts:

- **Workspace.** The only layer. Not everything needs one.
- **Chat.** Works alone or starts helpers. Can be opened by hand.
- **Helper.** No name, no face, no memory. Made for one job, visible below its
  chat while it works. Researcher and reviewer are ways to brief a helper.
- **Agent.** A lasting colleague with a name, a face, instructions, a model,
  its own chat and notes on what it learned. Exists only because the person
  made it or accepted a proposal of Klanker. Belongs to the person and can work
  in several workspaces, what it learned stays in the workspace it learned it in.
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

## Everybody has an own copy

Every device of every member has the whole workspace. Turns run on the own
devices only, in the own copy, and the copies are merged as with Git.

**Measured today:** chats, memory, rules, skills, plugins, calendars and
schedules travel. Ordinary files in the work folder do not, not even between
two devices of one person (`ufilesync.WORKSPACE_FILE_DOMAINS`; "code moves by
Git, never by file sync"). Memory that differs without a common history keeps
the version of the store and puts the other one aside, it is not merged. So
this is new work.

- **Git does it, hidden.** A repository of Klanker outside the folder, one
  commit per turn, exchange through the server of the workspace. This brings
  merging, history and undo. Tried with two copies: changes in different places
  of a file merge by themselves, the same line and the same picture do not.
- **Same place changed twice.** Text: Klanker combines both, keeps both
  versions and shows it on the tile, with undo. Pictures and other files: both
  stay, the person picks. Changed here and deleted there: the change stays.
- **When.** Fetch before a turn, send after it. Never while a turn is running,
  so no file changes under an agent.
- **What not.** Attached folders and repositories keep their own Git. Secrets
  (`.env`, keys), installed packages and build output stay where they are.
  Files over 50 MB are listed and fetched when needed.
- **First time.** Copies that already differ are combined, nothing is replaced.
- **Offline.** Work goes on and is merged later. The server of the workspace
  belongs to one member and can read everything in it. Someone who leaves gets
  nothing new, but keeps the copy they have. Both are said when sharing.
- **Which device.** The one the person works on if it can run turns, else their
  server. A member without either can read and write, but not start an agent.

Goes away: guest modes, the container for guests, guest rules for providers,
the badge and settings for them, and the lock switch.

**Stays, without a switch:** in a shared workspace a turn stays in the folder.
An own copy protects the other members, but not the own computer: a text of
somebody else could make the agent read private files and write them into the
shared folder. It is the check in the harness and the terminal
(`AGENTS_WORKDIR_LOCK`), which looks at paths and is no sandbox. So commands in
a shared workspace also ask first unless the member allows them.

## Limits of a team

- One agent speaks at a time. The lead decides who, or an agent names the next.
- After 12 messages without the person the team stops and asks. The number is
  a setting of the team.
- A quota or budget that is used up stops the whole team.
- Two agents of a team never write to the same files at once; writing goes through the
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
   specialist is still reachable. Then the surface with tiles and one input,
   and the new sidebar. Klanker gets tools to list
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
6. **Own copies.** Files of the work folder between the devices of one person
   first, then between people. Independent of 2 to 5, so it can be built at the
   same time.
7. **Own devices.** Remove running for guests and the lock switch. Needs 6:
   before it, a member would have no files to work on.

## Open questions to the owner

- Chats in a shared workspace: today all members see all of them. Proposal: own
  chats are private, others see only title and state, and one can be shared.
  Files, memory and "Later" are common.
- May Klanker start something from "Later" by itself? Proposal: it proposes on
  the tile, the person starts it.

## Existing data

Nothing is deleted. The chat of a topic stays where it is, its goal and
decisions are kept as its summary. A topic without a chat becomes a line under
"later". Specialists the person made become agents with their notes; the three
built-in ones disappear from view. A device with an older version keeps
working on the same data until it is updated.

## Acceptance

With a real model, on two computers:

1. One message with orders for two workspaces and a note for later: both start
   at the same time, the note is on its tile. Something new: it asks first.
2. A team of two agents solves one task in one chat, each reads the other's
   messages, and it stops at its limit.
3. The lines under "later" can be opened, started and deleted by hand.
4. A chat waits for an approval. Row, workspace, bell and phone show it; the
   answer on the phone clears all of them.
5. A guest starts a turn in a shared workspace: it runs on the guest's
   computer, and nothing runs on the owner's.
6. Two people change one file offline, first in different places, then in the
   same line. Both changes are there afterwards, and the version before too.

It fails if work lands in the wrong workspace without a question, if a team
runs on without a limit, or if any place still shows a cleared entry.

## Notes

Replaces the topic part of `docs/ORCHESTRATION.md`; that page is rewritten in
step 3. Job results, follow-up rounds, limits, approvals and schedules stay as
they are. Workspaces are not renamed.
