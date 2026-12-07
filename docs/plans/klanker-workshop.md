# Klanker Workshop — Design Doc (Rev 1)

**Status:** Rev 1 — DRAFT; slice 1 (map + plates + host docks + object-actions) implemented  
**Date:** 2026-11-29  
**Sources:** Armin Ronacher, "Build the Workshop Before the Software Factory" (Earendil); Interface Studies "We and Our Browser Tabs", "What Makes Software a 'Place'?", "When the Interface Flattens Into a Prompt", "Help Me, or Do It for Me?"; IBM *Object-Oriented Interface Design — CUA Guidelines* (1993). Field evidence: `docs/two-host-verification.md` hurdles 1–12.

---

## 1. Thesis

Klanker's center of gravity is currently a *console*: one chat, one selection, one stream of text. But the thing being built across workspaces, sessions, hosts, and paired relays is not a conversation — it is a **workshop**: a room where work-in-progress has a fixed place, where tools hang on walls, where a second machine (the NAS, a paired device, a board agent) is visibly *present* or *absent*, and where the human paces the machines instead of being paced by them.

Ronacher's framing: the atelier is what you build *before* the software factory — the small room where the craftsperson and the machines share attention. Attention is the constraint. The workshop's job is to make attention cheap: see everything at once, walk over to what needs you, ignore the rest.

This document designs the workshop as the **home surface** of the klanker app — not a modal, not a tab inside a workspace, but the room you arrive in and leave from.

## 2. Sources and the claims we build on

### 2.1 Ronacher — the atelier

- The harness stays stable while models improve; the *room around the work* is the durable investment. → The workshop is part of the harness, not a skin on it.
- Agents are durable: they suspend, resume, restart. → Sessions/personas on the map must show liveness honestly (running / idle / suspended / stale), not just existence.
- The human paces the machines. → Orchestration verbs live on the objects (select → act), and the human — never the map — initiates movement.

### 2.2 "We and Our Browser Tabs" — name and place

- Tabs are memory anchors, not pages; a work unit needs *a name and a place*. → A workspace plate gets stable identity: face, color, label, and a **fixed position** the user set or accepted.
- Spatial memory works but users don't trust it — closing feels like losing. → Position persistence is silent and immediate; nothing on the map is ever "closed" — archived objects leave a visible, restorable trace, not a hole.
- Ito's mixed-initiative lesson: an agent may *suggest* an arrangement once, dismissibly; the user owns the layout. → Any auto-arrangement ships as an explicit, single, dismissible suggestion ("Tidy up?"), never a silent reflow.

### 2.3 "What Makes Software a 'Place'?" — designed-for, not designed-in

- Harrison & Dourish: space is opportunity; place is understood reality. → The map only becomes a place through *designed-for* properties, not through rendering a graph:
  1. **Continuity** — it is there every launch, same as you left it.
  2. **Arrangement** — layout is authored, stable, and meaningful (near = related, inside a host's region = runs there).
  3. **Memory** — the surface remembers what happened (activity ghosts, last-seen) without spamming.
  4. **Interior** — the workshop has an inside; the chat, the inbox, a workspace are *rooms off it*, visited and left.
- Placeness fails when it's a feed. → The map is not chronologically ordered, not scroll-limited, not paginated. Objects stay put.

### 2.4 "When the Interface Flattens Into a Prompt" — recognition over specification

- Language-as-interface hides state and trains the Einstellung effect (everything becomes a prompt). → The workshop deliberately offers **no prompt box**. State is visible on plates; verbs are menu actions; the chat is one door among several.
- Interfaces that make reasoning visible resist premature execution. → Plates show *why* a workspace wants attention (approval pending, turn running, lease held, unread handoffs) — visible state first, action second.

### 2.5 "Help Me, or Do It for Me?" — the help taxonomy

- Carroll & Rosson's paradox of the active user: users act before learning. → The map must be *self-explaining*: every glyph either has a label or is discoverable via hover; no required legend.
- Help verbs: explains / identifies / shows / guesses / does. → Object-action menus cover "shows/does" (open, bind, share); a coachmark layer covers "explains/identifies" and is on-demand, never ambient.
- The Clippy lesson stands: proactive help fires once, dismissibly, and never blocks. (Same rule as 2.2's arrangement suggestion — one mechanism, two uses.)

### 2.6 IBM CUA (1993) — the contract underneath

- **Object-action paradigm:** select an object; the interface presents the actions valid for it. → The map's single interaction model: click object → action menu (Base UI popover). No hidden verbs, no mode-specific gestures beyond direct manipulation.
- **User in control:** user-driven (car), not program-driven (train); modes used judiciously. → Dragging objects is the only "mode"; everything else is selection + menu.
- **Reduce memory load:** recognition, defaults, immediate feedback. → Live state rendered on plates; every action previews its target (hover-highlight a host dock before drop).
- **Consistency / conceptual model:** few, meaningful object classes. → The map knows five objects (§3). Everything a user can see is one of them.
- **"No user errors":** invalid drops are impossible by construction — a host dock only accepts workspace plates; a rejected drop returns the plate home with the *reason*, not a dead-end.

## 3. Object model — five placed things

| object | identity | state rendered on it | its menu (object→action) |
|---|---|---|---|
| **Workspace plate** | persona face + label + color | activity (running turns), unread, approvals pending, lease, `sync_policy`, `origin_host_id` badge | Open · Inbox · New chat · Share… · Set host… · Settings · Archive |
| **Host dock** | device label + face + online dot | online/offline, self vs remote, `peers_degraded`, lease count | Details · (drop target) |
| **Session chip** *(slice 3+)* | title/first line | bound host, running, worktree | Open · Switch host · Fork |
| **Board card** *(slice 4)* | issue id + title | open/closed, assignee peer | Open on board · Link to ws · Mail agent |
| **Peer agent** *(slice 4)* | handle + face | recently-announced, endpoint hint | Mail · Mention |

Plates and docks ship in slice 1; chips/cards/peers are the same component grammar, later.

## 4. The map

- **Canvas:** pan/zoom-free in v1 — a fixed room, plates absolutely positioned. (Pan/zoom is a deferred axis; a room you have to navigate isn't a room.)
- **Host docks** line the edges: "This machine" dock plus one dock per paired hub/device (from `/v1/hub/links` + `/v1/workspaces/<ws>/hosts`). A workspace plate living *inside* a dock's region reads "runs on that host by default".
- **Arrangement persistence:** positions persist per instance in `localStorage` (`klanker.workshop.map.<inst>`) in slice 1 — silent, immediate, survives restart. Slice 3 promotes positions to a synced datom (`map:*` attrs in the ws store) so the room is the same on every device — *the* feature that turns layout into place (continuity + arrangement).
- **Motion discipline:** plates never move on their own. Arrival of a new workspace lands it in an unclaimed "mat" row at the bottom — placed, not scattered; the user may adopt it anywhere.

## 5. Orchestration

Direct manipulation where the semantics are real; menus everywhere else.

| gesture | meaning | wire |
|---|---|---|
| drag plate onto a host dock | default execution host | `PATCH /v1/workspaces/<ws>` `default_host` (verified spoke→hub route, field notes) |
| drag plate onto another plate | *(deferred — candidate: share/sync group)* | — |
| click plate | select → action popover | — |
| Open / double-click plate | enter the workspace room (chat) | existing `selectPersona` path |
| "Set host…" on a session chip | per-session binding | `POST /v1/workspaces/<ws>/sessions/<sid>/host` |

Everything destructive goes through the existing `dialogs.confirm`; everything reversible just happens with a toast + undo where cheap.

## 6. Board overlay (agents-board)

The board is the room's *bulletin wall*: projects as pinned clusters, open issues as cards near the workspace they belong to, recently-announced peers as present agents.

- **Attach model:** instance-level config `board_url` + cap token in the host vault (never in the workspace, never synced — same membrane as provider keys). Serve exposes a narrow proxy `/v1/klanker/board/*` so the browser never holds the token and CORS stays a non-question.
- **Mapping:** `project ↔ workspace` is user-set (a "pin to workspace" verb on either side), stored as a ws attr (`board:project`) so it syncs. Unmapped board items park on the wall's edge.
- **Honesty note:** this layer is new plumbing end-to-end (board JSON is `Accept: application/json` on the same paths; agent auth is `Bearer lpb_…` or DID challenge). Slice 1 ships the map without it and marks the seam.

## 7. Atelier — the room's feel

- **Identity by face, shape, color — not name.** Plates lead with `PersonaActivityAvatar` + a workspace color; labels are secondary text. This is the legasthenics commitment made structural: recognition (faces, positions, colors) does the work text usually does.
- **Low text density.** Plates show ≤3 words + glyphs; detail lives in hover/popover, not on the canvas.
- **State glyphs are concrete:** a green pulse = a turn running *now*; an amber seal = approval waiting; a moon = idle; a broken link glyph = `hub_offline`. Each maps to the same attention vocabulary the sidebar uses (`SidebarAttentionRow`) — one language, two surfaces.
- **Coachmarks** (one-shot, dismissible): "drop a workspace on a machine to move where it runs" — fires once on first map open.

## 8. Data surface — exists vs missing

**Exists (verified in this session):**
- `GET /v1/workspaces` → `WorkspaceRow` (`sync_policy`, `origin_host_id`, `default_host`, `sync_hosts`)
- `GET /v1/workspaces/<ws>/hosts` → `WorkspaceHosts` (members, `online`, `self`, `via`, leases, `hub_offline`, `peers_degraded`)
- `GET /v1/hub/links` (spoke) / `GET /v1/hub/devices` (hub)
- `PATCH /v1/workspaces/<id>` (`default_host`, `sync_policy`, …) — operator auth
- `GET /v1/workspaces/<ws>/inbox` — per-persona counts + handoffs (feeds approval/attention glyphs)
- `GET /v1/events` SSE (`workspace.changed`, `lease.changed`, `device.connected`, `ws.announced`) — slice 2 live layer

**Missing (slice gates):**
- A relay-side aggregate for "all workspaces + hosts + presence" in one call — slice 1 fans out `…/hosts` per ws (bounded, SWR-cached); worth a `/v1/workshop` summary route if the fan-out shows.
- Board proxy `/v1/klanker/board/*` + `board_url`/token plumbing (§6).
- `map:*` synced datoms for cross-device arrangement (slice 3).

## 9. Slices

- **S1 (this rev):** `?view=workshop` deep link + header/palette entry; canvas; workspace plates (face/label/state glyphs); host docks (self + hubs + remote members, online state); click→action popover; drag plate→dock = `default_host`; localStorage layout; arrival mat; first-run coachmark.
- **S2:** SSE-driven liveness (`/v1/events` already feeds parts of the app — extend the map's domain), turn-running pulse, lease badges, degraded-peer treatment.
- **S3:** positions as synced `map:*` datoms; session chips; workspace-group semantics for plate-on-plate.
- **S4:** board overlay (§6): attach flow, card pinning, peer presence, mail verbs.
- **S5:** atelier polish — suggestion engine ("Tidy up?" once), coachmark set, Grotesque visual pass, overlay quick-menu bridging the same object-action grammar.

## 10. Non-goals / deferrals

- Pan/zoom, minimap, saved layouts — deferred until the room outgrows a screen.
- Auto-arrangement beyond the one-shot suggestion — the user owns the layout (Ito).
- Multi-select / batch verbs — deferred; object-action grammar supports it later without redesign.
- The map is not a system monitor: no CPU/RAM graphs. Presence and attention are the only telemetry a place needs.
