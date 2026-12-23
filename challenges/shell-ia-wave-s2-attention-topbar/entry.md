---
name: shell-ia-wave-s2-attention-topbar
area: cli
needs: [shell-ia-wave-s1-host-ios]
accept: "cd apps/web && pnpm exec tsc --noEmit && node --import ./src/testing/register-tsx.mjs --experimental-strip-types --test src/mobileUx.test.tsx src/u17ShellNav.test.ts src/herderUiFinal.test.tsx"
surface: web
status: landed
evidence: M
provenance: klanker@202673f
---

# shell-ia-wave-s2-attention-topbar

Wave S2 of the Shell IA Grand Plan (`klanker@202673f`): consolidate topbar attention surfaces, remove duplicate/conflicting audio & settings entry points, and gate dev/prototype clutter.

1. **One Unified Attention Bell:** Merge `NeedsYouPanel` (currently using a confusing `Inbox` icon right beside the bell) and `NotificationCenter` into a single topbar Attention Bell with two tabs: **Action Required** (approvals/snooze/reply, urgent badge count) and **Activity** (notification feed). Frees a full topbar slot on mobile and desktop.
2. **Declutter Overflow & Topbar:** Remove redundant Workshop and fake "Live voice" topbar/overflow buttons; keep only real contextual actions (Search/`⌘K`, Export Chat via shared command registry, Workbench, App Settings).
3. **End Voice Vocabulary Collision:** Clearly separate **Dictation** (Mic in Composer), **Read Aloud** (toggle in Preferences / quick toggle), and **Meet** (pinnable plugin).
4. **Scope-Clear Settings & Operational Separation:** Label scopes distinctly (`App Settings` vs `Workspace Settings`), debug-gate `builtin.probe` and placeholder `Computer Use`, and move operational Workspace `Inbox` / A2A `AgentThreadsPanel` out of `WorkspaceModal` settings into Workbench/Missions activity.

## Acceptance

1. Topbar renders exactly ONE Attention trigger (no separate `Inbox`-icon `NeedsYou` button beside `Bell`).
2. `Probe` and `Computer Use` are hidden unless developer/debug mode is enabled.
3. All settings doors use unambiguous scope labels; `WorkspaceModal` contains configuration only.
4. `tsc --noEmit` 0 errors and all shell nav/mobile tests pass.

## Notes

- Depends on `shell-ia-wave-s1-host-ios`.
