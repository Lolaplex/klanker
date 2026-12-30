---
name: one-klanker
area: brain
needs: []
accept: one message to the Klanker chat starts work in the right workspace without a topic, two agents of a team exchange messages in one visible chat, and every chat that waits for the person shows it in its row, its workspace and the bell
surface: any
status: landed
evidence: V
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
[ Tell Klanker anything                              ]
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
  the right one. `@workspace` sets the target before sending.
- **Open a tile.** It grows on the same page and shows its chats, helpers,
  agents and "Later". Several can be open side by side on a wide screen, one on
  a phone. The input then goes to the one last touched, and says so.
- **Answers.** Results land on the tile. Klanker's own short answers stand
  above the input. The history can be opened and is never deleted.
- **Klanker hands out, it does not work itself.** It answers small questions,
  everything longer becomes a chat. So it is free again after seconds and
  several workspaces work at the same time. It asks "a new workspace or in this
  one?" when it is unsure. No router in front: the model decides with tools and
  gets the state of all workspaces each time.
- **Private.** Klanker belongs to no workspace. Today its chat is stored in the
  home workspace, or in the first of the list, and sharing or deleting that one
  would take it along. It moves to a place that cannot be shared.
- **Look.** Like a good Mac program on every system: large calm surfaces, depth
  instead of lines, movement that starts where the finger is, light and dark.
  Own CSS, no library. The first load is 4 KB below its limit, so the surface
  is loaded separately. Reduced motion and slow computers get it without blur.

### One surface for both kinds of people

There is no second mode and nobody is forced to hand out work.

- **Empty means simple.** With one workspace and nothing running there are no
  tiles, only the input in the middle, like any chat program. Tiles appear with
  the second workspace or the first running work. The surface grows with use.
- **A chat of your own.** "New chat" opens an ordinary chat
  over the whole window. It belongs to the open tile, else to "General", and
  can be moved. Nothing has to be chosen first.
- **From Klanker into a chat.** When an answer becomes a conversation, it opens
  as a chat and goes on there.
- **The sidebar stays short.** It lists the workspaces, folded, and in them only
  chats the person wrote in, the newest five. Chats that Klanker started for a
  piece of work are on the tile; they come into the list when the person writes
  in them. Everything older is found by search. Nothing is deleted.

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
Chats are always private, so a chat in a shared workspace reads the same. What
it writes into the common memory or a task is visible to the others; that it
writes nothing personal there is a rule for the agent, not a technical wall.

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

## Shared workspaces

A workspace is the project. Sharing it gives the other person a copy of their
own, on their own devices, and both copies stay the same in what belongs to the
project.

| common | private |
| --- | --- |
| project memory and decisions | chats |
| goals, tasks, "Later" with state and who does it | agents, teams, models, permissions |
| which repositories belong to it | the person's memory and devices |

- **No own sync for files.** Code travels through its repository, as today. An
  ordinary file in the work folder stays on its computer. Files put into a chat
  or made by one are fetched on demand between own devices, as today; attached
  to a task they are common.
- **Tasks are entries, not a text.** Two people can change different tasks at
  the same time without a conflict. For memory files that both changed, Klanker
  combines the text and keeps both versions.
- **From person to person.** One user id invites another. Each side has its own
  hub, the two hubs exchange the common part, and each hub passes it to all
  devices of its person. Nobody adds devices. One of the hubs must be reachable
  for the other.
- **What it is good for.** Both Klankers know the same goals and decisions, the
  tile shows what the other one did, and nobody does a task twice.
- Turns run on the own devices only, because there is no way to others.
- **Leaving.** The exchange ends, both keep their copy.

Today everything of a shared workspace goes to all members, chats included. The
common part must therefore be a list of what may leave, not of what may not.

Goes away: guests and their modes, the container for them, invites for single
devices, common chats, and the workdir lock with its switch. The permission
level of the chat decides. On the measured computer nothing was shared with
anybody, while 53 files carry rules for it.

## Limits of a team

- One agent speaks at a time. The lead decides who, or an agent names the next.
- After 12 messages without the person the team stops and asks. The number is
  a setting of the team.
- A quota or budget that is used up stops the whole team.
- Two agents of a team never write to the same files at once; writing goes through the
  lead or through separate work folders, as with chats on a repository.

## Stacks of cards

A tile is a small stack of paper. Every card holds one point. Names and front
cards stand at fixed heights, whatever a stack holds: up to two thin edges
below the front card and a small number next to the name say that there is
more. The stacks stay small and flat, with room around them, so the page reads
as an overview and not as a wall. A click or a swipe turns to the next card,
opening the workspace lays all cards out side by side. A stack has as many
cards as there are points, often just one.

**The grid follows the number of stacks.** Every row fills the same width, the
rows with fewer and wider stacks come first: 1 in the middle, 2, 3, 2+2, 2+3,
3+3, 3+4, 4+4, from nine on rows of four that scroll. A narrower window lowers
the most per row, a phone has one. Within a row names, cards and heights are
equal. The group stands in the middle of the page. The order is the person's
own order of workspaces, so a stack moves only when one is added or removed.

**Cards cost no tokens.** Klanker's own code builds them from what is stored
anyway. No model is asked, not when the page opens and not when it refreshes.

| Card | Shown when | Taken from |
| --- | --- | --- |
| Question or approval | something waits for the person | the waiting entry with its choices |
| Work | a chat or helper runs | its list of steps, else the current tool |
| Result | a turn ended and was not seen yet | first lines of the answer, changed files, tests |
| Pictures and files | a turn made some | the files of that turn |
| Answer | a plain answer without changes | first lines of the answer |
| Goal | the workspace has one | goal and tasks |
| Date | something is planned | the planned entries |
| Team | a team is talking | last messages, count to twelve |
| Later | ideas are waiting | the list "later" |

- Order: waits for the person, new result, work, date, goal, later. A card that
  was seen moves to the back. Nothing turns by itself while a pointer or a
  finger is on the stack.
- Unknown content falls back to the answer card, so a card is never empty.
- An agent that is already answering may add a card of its own through the
  blocks the chat can draw today (figure, table, chart). That is part of the
  answer, never an extra call.

## Keep, optional, replace

The full list of what the interface does today is in
`evidence/interface-today.md`. Step 3 is done when every line there still works
or is named here as replaced. Existing parts are moved, not written again.

**Keep as it is**
- Sidebar: animated face, folding with its motion and shortcut, search, new
  chat, plus and gear on hover, renaming, own order, all menus, sync display,
  add workspace, plugins.
- Chat bar: permissions, model with effort and speed, helper model, favourites,
  files by button, paste and drop, `/` and `@`, dictation, live voice, steering,
  stop, kept drafts. Only the model
  picker carries text, everything else is an icon, and nothing is added for the
  target: Klanker decides, `@workspace` in the message says it beforehand, and
  with an open stack the message goes there, which the placeholder names.
- Chat: everything, with thinking, tool steps, approvals with differences,
  forking, reading aloud, reactions, costs, continuing after a limit.
- The empty chat with its four suggestions and the temporary chat, bell with
  its three tabs, planned entries, command search, export, start animation.

**Optional**
- Start with the overview or with the last chat.
- Stacked or laid out, remembered per person.
- The field of lights as background of a work card with several helpers.

**Replace**
- The switch Chat / Orchestrator: one row "Overview" in the same place.
- Orchestrator page, list of recent dispatches and topic cards: stacks and the
  short notes above the chat bar.
- Topics with their page: goal, decisions, next action and chats move to the
  goal card. Merging, splitting and locking topics goes away.
- The page of workspaces: stacks, settings stay behind the gear.
- Specialists: agents (step 4).

**Folded sidebar.** It keeps its narrow form and gets a purpose: below search
and new chat stand the workspaces as short signs with their state (working,
waits for you, new result). So the state is visible from inside any chat. The
face stays at the top of the sidebar only, the chat bar gets no second one.

## Steps

Each step is one pull request that can be used on its own.

1. **States.** Nothing new is stored beside the chat. The last message of a
   chat says how it ended: with a question, a failure or a limit. This is
   synced with the message, so every device knows it. The list "waits for you"
   is read from there, together with open approvals and the budgets that are in
   `needsyou_store` today. An answer or any new message removes the entry
   everywhere by itself; putting an entry away without an answer is stored.
   Sidebar, bell and push read this one list, with buttons that fit. Known
   gap: read or unread is still kept per device.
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
6. **Clearing out.** First a list which of the 53 files serve the own devices
   and which other people: both use pairing, `sync_hosts` and
   `remote_dispatch`. Then the part for other people goes, in small steps. An
   existing share stops with a message, both sides keep all data.
7. **Sharing** from user id to user id: memory, goals and tasks. After 6.

## Decided by the owner

- No agent and no Klanker starts a turn by itself. Something like that may come
  much later as an option that is off.
- Chats are private. Common are memory, goals and tasks.
- Code is not synced, repositories do that.

## Existing data

Nothing is deleted. The chat of a topic stays where it is, its goal and
decisions are kept as its summary. A topic without a chat becomes a line under
"later". The first workspace is
shown as "General". Only its label changes, and only where nobody renamed it:
the id `default` is a folder name that devices and links already use. Progress
is shown as a bar only when a chat works through a list of steps, else just as
running. Specialists the person made become agents with their notes; the three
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
5. A person invites another one by user id. Memory and tasks arrive on all
   devices of that person, and no chat and no personal memory does.
6. Two people change two tasks offline and the same memory file. Both changes
   are there afterwards, and the versions before too.
7. A new user with one workspace sees an input and no tile, asks a question and
   goes on in a chat without having chosen anything.

It fails if work lands in the wrong workspace without a question, if a team
runs on without a limit, or if any place still shows a cleared entry.

## Result

Tried on 2026-12-30 with a real model and two servers of two people. A second
own computer is covered by the test with three servers (`gate-two-host.py`).

- 1 to 4, 6 and 7 hold as written.
- 5 holds for the device that joined. On the other own devices of that person
  goals, tasks and the plain notes arrive. Notes in the split folders
  (`concepts`, `entities`, `workflows`, `notes`, `projects`) never travelled
  between own devices, also not before; that is a gap of its own.
- **Cost of a team.** One model turn for each message, 3 to 21 seconds with a
  small model, and a hand-over line of about 50 characters. The model used
  here reports no tokens, so there is no price per message yet.
- Files are not shared as part of a task: tasks have no attachments.
- "Later" and teams started by hand take the model picked in the chat bar.

Found by trying it out and repaired: a workspace made on one of three own
devices dropped out of the sync, a failed turn was counted twice in the bell,
"later" of all workspaces showed up in one, and a server that was still
starting left an empty chat list behind. A word of the person to a
helper was taken for a mistake by the chat and corrected back, the helper lost
its model on the way, and a helper that outlived a restart never counted as
finished.

The list of today's interface was checked line by line against the new code.
Brought back: what a helper does or asks right now in its row, a failed stop as
an error, and the field of lights, now behind a work card with several helpers.
Replaced beyond the list above: the second number on the bell is the colour of
the first, and a click on a helper opens it inside the chat. The device picker
in the header was already unreachable before.

## Notes

Replaces the topic part of `docs/ORCHESTRATION.md`; that page is rewritten in
step 3. Job results, follow-up rounds, limits, approvals and schedules stay as
they are. Workspaces are not renamed.
