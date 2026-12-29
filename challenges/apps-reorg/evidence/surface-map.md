# surface-map — klanker web user-facing surfaces → `apps/` filing plan

Inventory of every user-facing surface in `apps/web/src/` (built-in plugins,
panels, tabs, standalone apps) mapped to a proposed `apps/` home or an
explicit exclusion. Scope is presentation only: the daemon's `/v1/*` HTTP API
stays untouched — it is a wire contract, not a surface.

Inventory method: scan of `apps/web/src/plugins/builtin*.ts(x)` and
`plugin*.tsx` (the plugin registry), `apps/web/src/components/` panels and
tab containers (`WsManageTabs`, `WorkbenchRail/tabs`), and shell-level apps
(`QuickAskApp`, onboarding, settings).

## 1. Built-in plugins (primary plugin-ribbon surfaces)

| surface | source | proposed `apps/` home | notes |
|---|---|---|---|
| Map (`id: "map"`) | `plugins/builtinMap.tsx` | `apps/map/` | workspace graph/topology view |
| Meet (`id: "meet"`) | `plugins/builtinMeet.tsx`, `components/meet/MeetPanel.tsx` | `apps/meet/` | live presence/rooms surface |
| Missions (`id: "missions"`) | `plugins/builtinMissions.tsx`, `components/missions/` | `apps/missions/` | mission overview + detail + job timeline |
| Workshop (`id: "workshop"`) | `plugins/builtinWorkshop.tsx`, `components/workshop/` | `apps/workshop/` | artifact/creation workspace |
| Probe (`id: "probe"`) | `plugins/builtin.ts` | `apps/probe/` | host/instance probing |
| Home | `plugins/pluginHome.tsx` | `apps/home/` | landing/default plugin |
| Books | `plugins/pluginBooks.tsx` | `apps/books/` | reading/knowledge surface |
| Canvas | `plugins/pluginCanvas.tsx` | `apps/canvas/` | freeform canvas surface |
| Studio | `plugins/pluginStudio.tsx` | `apps/studio/` | authoring surface |
| Sheet | `plugins/pluginSheet.tsx` | `apps/sheet/` | tabular/data surface |
| NodeFlow | `plugins/pluginNodeFlow.tsx` | `apps/nodeflow/` | graph editor surface |
| IssuesBoard | `plugins/pluginIssuesBoard.tsx` | `apps/issues/` | issue-tracking board surface |
| AudioBooth | `plugins/pluginAudioBooth.tsx` | `apps/audiobooth/` | voice/audio surface |
| JetsCanvas | `plugins/jetsCanvas.tsx` | merged into `apps/canvas/` | experimental variant; fold or drop on move |

## 2. Shell surfaces (nav-level, not plugins)

| surface | source | proposed `apps/` home | notes |
|---|---|---|---|
| Chat / threads console | `components/ChatConsole.tsx`, `ChatSidebarView.tsx`, `ChatsPage.tsx`, `ChatCards.tsx` | `apps/chat/` | core product surface |
| QuickAsk | `components/QuickAskApp.tsx` | `apps/quickask/` | standalone hotkey app |
| Onboarding | `components/OnboardingFrame.tsx`, `OnboardingEmpty.tsx`, `FirstPersonaCard.tsx`, `onboarding.ts` | **excluded** — stays in shell | one-time flow, not a persistent app |
| Settings | `components/SettingsPanel.tsx`, `NotificationSettings.tsx`, `UserProfileSettings.tsx`, `UpdaterSection.tsx` | `apps/settings/` | includes devices/providers/notifications tabs |
| Command palette / omnisearch | `components/CommandPalette.tsx` | **excluded** — shell chrome | overlay, not an app |
| Mobile tab bar / nav drawer / primary rail | `components/MobileTabBar.tsx`, `NavDrawer.tsx`, `PrimaryRail.tsx` | **excluded** — shell chrome | navigation furniture |

## 3. Embedded panels and tabs (workspace/session-scoped)

| surface | source | proposed `apps/` home | notes |
|---|---|---|---|
| Approvals / NeedsYou | `components/ApprovalReview.tsx`, `NeedsYouPanel.tsx` | `apps/inbox/` | merge with team inbox: one attention surface |
| Team inbox / WsInbox | `components/WsInboxTab.tsx` | `apps/inbox/` | same target as above |
| Attention center / notifications | `components/AttentionCenter.tsx`, `NotificationCenter.tsx` | `apps/inbox/` | same target |
| Traces / debug | `components/TracesPanel.tsx`, `KbDebugOverlay.tsx`, `kbDebug.ts` | `apps/devtools/` | developer observability bundle |
| Activity / continuum lane | `components/ContinuumSessionLane.tsx`, `ToolTimeline.tsx` | `apps/activity/` | session timeline surface |
| Artifacts strip / archive | `components/ArtifactStrip.tsx`, `ArchivePanel.tsx` | `apps/artifacts/` | browse surface; artifact bytes stay in blob lane |
| Workbench | `components/workbench/WorkbenchRail.tsx`, `workbench/tabs.tsx` | `apps/workbench/` | file/diff workspace incl. `UnifiedDiffView` |
| Specialists / agent threads | `components/SpecialistsTab.tsx`, `AgentThreadsPanel.tsx`, `AgentAppsSection.tsx` | `apps/agents/` | agent management surface |
| Orchestrator views | `components/OrchestratorWorkspacesView.tsx`, `OrchestratorTopicsList.tsx`, `OrchestratorCommandOrgan.tsx`, `OrchestratorAskDialog.tsx` | `apps/orchestrator/` | multi-workspace command surface |
| Devices & sync | `components/DevicesSyncTab.tsx`, `ConnectDeviceModal.tsx` | `apps/settings/` (tab) | pairing stays under settings |
| Workspace manage/share | `components/WsManageTabs.tsx`, `WsInviteCard.tsx`, `WorkspaceModal.tsx`, `WorkspaceHealthCard.tsx` | `apps/workspaces/` | workspace admin surface |
| Persona editor / face controls | `components/PersonaEditorModal.tsx`, `PersonaFaceControls.tsx` | `apps/personas/` | persona authoring |
| Voice panel / live voice | `components/VoicePanel.tsx`, `LiveVoiceOverlay.tsx` | `apps/audiobooth/` | fold into audio app |
| Computer-use panel | `components/ComputerUsePanel.tsx` | `apps/devtools/` | sandbox/CU inspection |
| Plugin gallery | `components/PluginGalleryPanel.tsx` | `apps/settings/` (tab) | plugin enable/disable is configuration |
| Share snapshot viewer | `components/ShareSnapshotViewer.tsx` | **excluded** — read-only embed route | public render surface, no app chrome |
| Passkeys / auth gate | `components/PasskeysCard.tsx`, `AuthGate.tsx` | **excluded** — auth boundary | security chrome, not an app |
| Checkpoints | `components/CheckpointCard.tsx` | `apps/activity/` | part of session timeline |

## 4. Explicit exclusions (never filed under `apps/`)

| thing | reason |
|---|---|
| `/v1/*` daemon API | wire contract owned by agents-relay/klanker serve; presentation re-org must not move it |
| services layer (`services/*.ts` API clients) | data access, not a surface; moves only if its owning app moves |
| hooks/lib/types/i18n | shared kernel; stays in a `shell/` or `shared/` layer |
| test files (`*.test.ts(x)`) | travel with their surface's move |
| activity/ambient/klanker visual engine | shell rendering primitives, not surfaces |

## 5. Completeness check

Every directory under `apps/web/src/components/` and every plugin id in
`plugins/builtin.ts`/`plugin*.tsx` appears exactly once above (app home or
exclusion). Double-filing resolved: voice surfaces → `apps/audiobooth/`;
attention surfaces → `apps/inbox/`; JetsCanvas → merged into canvas.

This is the plan, not the move. Directory migration happens in a follow-up
entry gated on `intent-ui`/`generative-spaces` layout decisions.
