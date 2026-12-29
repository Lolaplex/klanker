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

| | Klanker | chat, agent, team |
| --- | --- | --- |
| its workspace: files, chats, memory | all own ones | yes |
| other workspaces | yes | no |
| the person's own memory | yes | yes |

A chat that needs something from elsewhere gets it in the brief from Klanker.
Chats are always private, so no second set of rules for shared workspaces is
needed. Nothing personal is written into a shared project folder; that is a
rule for the agent, not a technical wall, and sharing says so.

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

## Files travel with Git

**Measured today:** chats, memory, rules, skills, plugins, calendars and
schedules travel between the devices of a person. Ordinary files in the work
folder do not. Connected repositories give every chat its own branch.

One mechanism, two meeting places:

- **The project has a repository** (GitHub or another server): that is the
  sync. Every own device gets it, a chat works on its own branch, and finished
  work goes in as a pull request or directly, as the project is set.
- **It has none:** Klanker keeps the folder in Git without showing it, and the
  own hub is the meeting place. Fetch before a turn, send after it, never while
  one is running. It can be moved to GitHub later without losing history.

Tried with two copies: changes in different places of a file merge by
themselves, the same line and the same picture do not. Then: text is combined
by Klanker, both versions stay and the tile shows it with undo; of pictures
both stay and the person picks. Changed here and deleted there: the change
stays. Secrets (`.env`, keys), installed packages and build output are left
out. Files over 50 MB are listed and fetched when needed.

## Sharing is for the project, not for the workspace

Shared with another person are **the project folder and what is written in it**:
files, project notes, decisions, the list "Later". They are files, so they
travel the same way. **Never shared:** chats, agents, the person's memory,
permissions, devices. A single chat can be handed over as a copy.

- **From person to person.** One user id invites another. Each side has its own
  hub, the two hubs exchange the project, and each hub passes it to all devices
  of its person. Nobody adds devices, and nobody needs an account on the
  other's computer. At least one of the two hubs must be reachable for the
  other. With a repository on GitHub the hubs do not have to meet at all.
- **What the person gets from it.** The tile shows what the other one changed
  ("Alex: 3 changes since yesterday"), both Klankers know the same decisions,
  and one common list says what is open. No Git knowledge needed.
- **Leaving.** The exchange ends, both keep their copy.
- Turns run on the own devices only, because there is no way to others any more.

Why not more: on the measured computer no workspace was shared with anybody,
the only real cooperation runs through GitHub, and 53 files in the suite carry
rules for shared workspaces and guests. Three independent reviews refused
common chats and live state for this reason.

Goes away: guests and their modes, the container for them, invites for single
devices, common chats, the second rule set for shared workspaces, and the
workdir lock with its switch. Texts of other people in the folder are as risky
as a foreign repository or a web page; the permission level of the chat
decides, as it does there.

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
   from a chat in A.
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
6. **Files.** Folder without a repository between the devices of one person;
   a connected repository arrives on every own device. Independent of 2 to 5,
   can be built at the same time.
7. **Clearing out.** First a list which of the 53 files serve the own devices
   and which other people: both use pairing, `sync_hosts` and
   `remote_dispatch`. Then the part for other people goes, in small steps. An
   existing share stops with a message, both sides keep all data.
8. **Sharing a project** from user id to user id, on top of 6.

## Decided by the owner

- No agent and no Klanker starts a turn by itself. Something like that may come
  much later as an option that is off.
- Chats are private.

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
5. A person invites another one by user id. The project arrives on all devices
   of that person, and no chat, memory or agent of the first one does.
6. Two people change one file offline, first in different places, then in the
   same line. Both changes are there afterwards, and the version before too.

It fails if work lands in the wrong workspace without a question, if a team
runs on without a limit, or if any place still shows a cleared entry.

## Notes

Replaces the topic part of `docs/ORCHESTRATION.md`; that page is rewritten in
step 3. Job results, follow-up rounds, limits, approvals and schedules stay as
they are. Workspaces are not renamed.
