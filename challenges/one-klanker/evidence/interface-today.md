# What the interface does today

Taken from the source on 2026-12-30, file by file. This is the check list for step 3: every line is still there afterwards, or the entry names it as replaced. The line numbers age.


## PrimaryRail (desktop sidebar, `hidden md:flex` — never on phones)
- Left rail nav, width 224px expanded / 52px collapsed | desktop only (md+); hidden below 768px | components/PrimaryRail.tsx:374-386
- Rail width animate with 0.34s cubic-bezier ease on collapse/expand | whenever collapse state changes | components/PrimaryRail.tsx:380-385
- "Chat / Orchestrator" segmented mode switch (two tabs, active one raised) | expanded rail when `onChangeShellMode` provided | components/PrimaryRail.tsx:293-303
- Single icon button toggling Chat↔Orchestrator mode | collapsed rail, mode switching enabled | components/PrimaryRail.tsx:280-292
- Search button labelled "Search" with ⌘K / Ctrl K kbd hint (platform-detected: ⌘K on mac/iOS, Ctrl K elsewhere) | expanded rail when `onOpenSearch` set | components/PrimaryRail.tsx:87,389-409
- Search button tooltip includes the shortcut | same | components/PrimaryRail.tsx:394
- Search button collapses to icon-only 40px square | collapsed rail | components/PrimaryRail.tsx:397-399
- Nav entries: Chat (herder), Topics/Missions, Specialists — icon + 11px label | orchestrator mode, expanded | components/PrimaryRail.tsx:75-79,307-329
- In orchestrator mode the herder entry is relabelled "Orchestrator" | when `onChangeShellMode` set | components/PrimaryRail.tsx:313
- Nav entries collapse to centered icon-only 40px buttons with `title` tooltip labels | collapsed rail | components/PrimaryRail.tsx:206-217
- Active nav entry highlighted bg + inset ring | the currently active view | components/PrimaryRail.tsx:207-209
- Accent count badge "N topics with news" on Missions entry | activeMissionCount > 0 | components/PrimaryRail.tsx:218-228
- Missions badge repositioned to corner overlay dot | collapsed rail | components/PrimaryRail.tsx:222-224
- Workspaces entry (folder icon) in the nav list | orchestrator mode | components/PrimaryRail.tsx:330
- Pinned plugin nav entries with plugin ribbon glyphs | both modes (chat: bottom slot, orchestrator: inline) | components/PrimaryRail.tsx:331-335,436
- Plugin manager entry (puzzle icon, "Plugins") | both modes | components/PrimaryRail.tsx:81-85,336-437
- Topics sub-list nested indented under Missions entry | orchestrator mode, expanded, `onOpenTopicMission` set | components/PrimaryRail.tsx:316-327
- "New chat" plus-icon action button | chat mode, collapsed rail only | components/PrimaryRail.tsx:340-348
- Chat entry (message icon) in collapsed strip | chat mode, collapsed rail | components/PrimaryRail.tsx:349
- Full ChatSidebarView session list embedded | chat mode, expanded rail | components/PrimaryRail.tsx:351-372
- SyncProgressPill in rail footer | when sync is actively transferring / error | components/PrimaryRail.tsx:414-418
- "Add workspace" footer button (plus icon, label "Workspace") | chat mode; icon-only when collapsed | components/PrimaryRail.tsx:419-431
- Entire workspace-actions footer hidden when nothing to show | orchestrator mode with idle sync | components/PrimaryRail.tsx:414,433
- Right-click on workspace rows opens context menu (delegated or local fallback) | always, when handlers exist | components/PrimaryRail.tsx:167-184
- Context menu entry "Rename workspace" (pencil) | workspace context menu | components/PrimaryRail.tsx:137-142
- Context menu entry workspace settings (gear) | workspace context menu | components/PrimaryRail.tsx:143-148
- Context menu entry share/invite (share icon), disabled when no handler | workspace context menu | components/PrimaryRail.tsx:149-155
- Separator before danger zone in workspace menu | always | components/PrimaryRail.tsx:156
- Danger entry "Delete/leave workspace", disabled (greyed, not-allowed cursor) for the home workspace; different label for home vs non-home | workspace context menu | components/PrimaryRail.tsx:157-164

## ChatSidebarView (chat list inside rail)
- "New chat" full-width button with plus icon | top of chat sidebar, always | components/ChatSidebarView.tsx:247-255
- Sessions grouped under uppercase micro-headings "Today" / "Yesterday" / "Earlier", empty groups omitted | single-workspace mode | components/ChatSidebarView.tsx:127-148,354-359
- Sessions sorted most-recent-first | always | components/ChatSidebarView.tsx:130-131
- Sessions with id prefix `routine:` hidden from the list entirely | always | components/ChatSidebarView.tsx:55-59
- Empty state text "No chats yet" | no visible sessions | components/ChatSidebarView.tsx:352
- Chat row: message icon + truncated label (falls back to session id), tooltip with full label | each session | components/ChatSidebarView.tsx:215-240
- Active chat row highlighted with inset ring | selected session | components/ChatSidebarView.tsx:231-235
- Pulsing accent dot on a chat row | while the session is pending | components/ChatSidebarView.tsx:239
- Taller rows (min-h-11) and 13px text | phone width (max-md) | components/ChatSidebarView.tsx:231,238
- Right-click on a chat row opens context menu | when rename or delete handler exists | components/ChatSidebarView.tsx:227-230
- Chat context menu: "Rename" (pencil, disabled without handler) | menu | components/ChatSidebarView.tsx:166-172
- Chat context menu: separator + danger "Delete" (trash, red) | menu | components/ChatSidebarView.tsx:173-181
- Inline rename: row swaps to autofocused text input | after choosing Rename | components/ChatSidebarView.tsx:188-213
- Rename commits on Enter/form submit or input blur, only when title non-empty and changed | editing | components/ChatSidebarView.tsx:156-163,193-203
- Escape cancels rename without saving | editing | components/ChatSidebarView.tsx:204-209
- Multi-workspace mode: collapsible workspace sections replace the date groups | more than one workspace | components/ChatSidebarView.tsx:85,258-350
- Workspace section header: chevron down/right + bold truncated label + sync badge | multi mode | components/ChatSidebarView.tsx:284-307
- Click workspace header toggles expansion and switches to that workspace | multi mode | components/ChatSidebarView.tsx:289-298
- Active workspace section tinted | its workspace is active | components/ChatSidebarView.tsx:272-274
- Expanded workspace state persisted to localStorage and restored across sessions | multi mode | components/ChatSidebarView.tsx:11,118-125
- Active workspace auto-expands if collapsed | multi mode | components/ChatSidebarView.tsx:105-116
- Workspace order honours user-saved order, refreshed live on `storage` events and `klanker:workspace-order-changed` | multi mode | components/ChatSidebarView.tsx:89-103
- Hover-revealed plus button "New chat in {name}" per workspace section — opacity-0 until group hover/focus; always visible on touch widths | multi mode | components/ChatSidebarView.tsx:308-322
- Hover-revealed settings gear per workspace section (same reveal behaviour) | multi mode | components/ChatSidebarView.tsx:323-337
- Right-click on workspace section header opens workspace menu | multi mode when handler exists | components/ChatSidebarView.tsx:276-282
- Expanded body: indented, left-bordered list of that workspace's chats | multi mode expanded | components/ChatSidebarView.tsx:339-347
- "No chats yet" inside an empty expanded workspace | multi mode | components/ChatSidebarView.tsx:341-343

## OrchestratorTopicsList (topics under Missions)
- Empty state "No active topics yet" | no active topics | components/OrchestratorTopicsList.tsx:99-101
- Done/archived/inactive topics filtered out — only active/running/waiting shown | always | components/OrchestratorTopicsList.tsx:82-85,95
- Topic row: status dot + truncated title | each topic | components/OrchestratorTopicsList.tsx:133-153
- Status dot green pulsing | topic running or has running jobs | components/OrchestratorTopicsList.tsx:134-141
- Status dot amber | status waiting or blocked | components/OrchestratorTopicsList.tsx:138-139
- Status dot muted grey | idle topic | components/OrchestratorTopicsList.tsx:140
- Small workspace label line under topic title | when workspace_label present | components/OrchestratorTopicsList.tsx:145-152
- Pill counter chip with running-jobs count | running_jobs > 0 | components/OrchestratorTopicsList.tsx:154-161
- Click topic opens its mission chat | always | components/OrchestratorTopicsList.tsx:114
- Active topic row highlighted | its primary session is open | components/OrchestratorTopicsList.tsx:127-131
- Right-click topic opens menu: "Open chat", "Rename", "Mark as done", separator, danger "Archive topic" | when onTopicAction provided | components/OrchestratorTopicsList.tsx:35-70,115-126

## WorkspaceSwitcherMenu (badges & sync pill)
- SyncBadge renders nothing | badge kind "none" | components/WorkspaceSwitcherMenu.tsx:17
- Spinning refresh icon badge | kind syncing | components/WorkspaceSwitcherMenu.tsx:20
- Amber alert icon badge | kind stalled | components/WorkspaceSwitcherMenu.tsx:21
- Users icon badge plus member count in mono when count > 1 | kind shared | components/WorkspaceSwitcherMenu.tsx:22
- Lock icon badge | kind local (private workspace) | components/WorkspaceSwitcherMenu.tsx:23
- Red wifi-off icon badge | kind offline | components/WorkspaceSwitcherMenu.tsx:24
- Badge colors: red offline, amber stalled, dim others | per kind | components/WorkspaceSwitcherMenu.tsx:7-13
- Every badge carries tooltip + aria-label with explanation | always | components/WorkspaceSwitcherMenu.tsx:19
- Sync progress pill shown only during real transfer or error — hidden for local/synced/waiting/idle states | phase-based | components/WorkspaceSwitcherMenu.tsx:29-41,56
- Pill label variants: "Sync issue" / "Sync stalled" / "Sync offline" / "Sync {synced}/{total}" / "Sync…" | per phase/progress | components/WorkspaceSwitcherMenu.tsx:43-52
- Pill red-toned in error, amber when stalled/offline, dim otherwise | per phase | components/WorkspaceSwitcherMenu.tsx:61-67
- Pill tooltip appends the underlying error detail text | when error present | components/WorkspaceSwitcherMenu.tsx:59-60,68
- Pill shows determinate mini progress bar (percent width, min 6%) | syncing/bootstrapping with ops_total > 0 | components/WorkspaceSwitcherMenu.tsx:75-81
- Pill shows spinning refresh icon | syncing without countable ops | components/WorkspaceSwitcherMenu.tsx:82-84
- Pill shows alert/wifi-off icon | error, stalled, offline | components/WorkspaceSwitcherMenu.tsx:72-73
- Pill clickable to open sync settings, keyboard-activatable with Enter/Space | when onClick passed | components/WorkspaceSwitcherMenu.tsx:89-112

## Header — mobile bar (<768px)
- Mobile app bar 56px: identity, mode switch, notification cluster, optional host button, overflow button | below md breakpoint | components/Header.tsx:317-400
- 76px left inset padding for macOS traffic-light buttons | Tauri mac, not fullscreen | components/Header.tsx:284,318
- Identity button: persona sprite + name; tap opens customize | mobile | components/Header.tsx:322-337
- Identity shrinks to icon-only and hides entirely below 359px width | very narrow phones when mode switch present | components/Header.tsx:329
- Long-press (450ms) on identity opens touch context menu | mobile & desktop identity | components/Header.tsx:280-283
- Right-click identity opens context menu | both bars | components/Header.tsx:325,420
- Identity context menu entry "Customize Klanker" | always | components/Header.tsx:258-264
- Identity context menu entry "Collapse/Expand sidebar" with matching panel icon | desktop only (dead action omitted on mobile) | components/Header.tsx:266-274
- Mobile Chat/Orchestrator segmented mode switch in the bar | when `onChangeShellMode` provided | components/Header.tsx:338-362
- Workspace chip (compact variant) in notification cluster | mobile | components/Header.tsx:366
- Accent pill with pending-approvals count, tooltip "Pending approvals" | count > 0 | components/Header.tsx:367-375
- Notification center slot | mobile & desktop | components/Header.tsx:376,448
- Compact HostPicker monitor button in the bar | only when >1 host rows or repo-pinned — hidden when no real choice | components/Header.tsx:249-251,378-391
- "More actions" (⋯) round 44px button opens bottom sheet | mobile | components/Header.tsx:392-399
- Bottom sheet "More actions" with uppercase header | mobile overflow | components/Header.tsx:499-550
- Sheet row "Connection problem" with joined reasons as detail | only when degraded | components/Header.tsx:502-510
- Sheet row "Command palette / Search" (detail: chats, actions, settings) | mobile overflow | components/Header.tsx:511-517
- Sheet row "Export chat" expandable with rotating chevron | export enabled | components/Header.tsx:518-534,162
- Expanded export submenu inside sheet | after tapping Export chat | components/Header.tsx:528-532
- Sheet row "Workspace: {name}" detail shows "currently open" vs "files, memory, access, devices" | mobile overflow | components/Header.tsx:535-541
- Sheet row "App settings" (detail: providers, devices, notifications) | mobile overflow | components/Header.tsx:542-548
- Every sheet action closes the sheet before running | mobile overflow | components/Header.tsx:245-248

## Header — desktop command row (≥768px)
- Dense 44px command row hidden below md | desktop | components/Header.tsx:405-497
- Identity/sidebar slot exactly matches rail width and animates with the same 0.34s easing | desktop, collapse transitions | components/Header.tsx:409-415
- Clicking identity/persona area toggles sidebar; tooltip names "Expand/Collapse sidebar (Ctrl/⌘ B)" | desktop | components/Header.tsx:417-435
- Klanker name text next to persona sprite, hidden when collapsed | desktop expanded | components/Header.tsx:430-434
- "no relay connected" dim text in breadcrumb | no active instance | components/Header.tsx:438
- Workspace chip in breadcrumb nav when connected | desktop | components/Header.tsx:438
- Pending-approvals accent pill | count > 0, desktop | components/Header.tsx:442-446
- Host/provider controls slot injected in the row | desktop | components/Header.tsx:447
- Chat export menu behind ⋯ icon button; disabled state honoured | when exportMenu provided | components/Header.tsx:449-467
- Export menu entries: "Save chat…", "Diagnostic export…", "Copy as Markdown" — one shared table for desktop and mobile | menu open | components/Header.tsx:132-136,292-310
- Markdown entries disabled when chat is empty | export menu | components/Header.tsx:296
- WifiOff "Connection degraded" button, tooltip lists reasons + "open Settings → Devices", click opens Devices | only when relay degraded or hub offline — never shown healthy or during boot/starting/warming | components/Header.tsx:105-115,231-238,468-478
- Degraded reasons combine relay status detail and "Your other devices cannot be reached" | degraded | components/Header.tsx:235-237
- Settings gear ghost button | desktop | components/Header.tsx:479-481
- Window controls minimize / maximize / close with divider | Tauri desktop except macOS | components/Header.tsx:482-495
- Whole header is a Tauri drag region (window draggable by empty bar areas) | desktop app | components/Header.tsx:314,319,405
- Header is memoized (React.memo) — behaviour, not user-visible | — | components/Header.tsx:555

## MobileTabBar (phone bottom nav)
- Bottom tab bar, fixed 5-slot max row, 56px high | below md breakpoint only (`md:hidden`) | components/MobileTabBar.tsx:73-86
- Safe-area bottom padding via env(safe-area-inset-bottom) | notched phones | components/MobileTabBar.tsx:78
- In chat mode only the chat tab shows, plus a dedicated "Chats" tab (MessagesSquare icon) | shellMode chat | components/MobileTabBar.tsx:31,81
- Core tabs: Chat, Topics/Missions, Specialists with labels | orchestrator mode | components/MobileTabBar.tsx:31,82
- At most one favorite plugin tab (first pinned entry) | when plugins pinned | components/MobileTabBar.tsx:32,83
- Plugins tab always last | always | components/MobileTabBar.tsx:84
- Active tab brightened; inactive dimmed | tab state | components/MobileTabBar.tsx:53-54
- Mini accent count badge overlapping Missions tab icon | activeMissionCount > 0 | components/MobileTabBar.tsx:62-66
- 44px minimum touch target per tab, 10px labels truncated | always | components/MobileTabBar.tsx:52,68

## ContextMenu (universal right-click/long-press menu)
- Right-click menu portal-rendered at pointer position | desktop pointer | components/ui/ContextMenu.tsx:256-271
- Menu flips/clamps inside viewport with 8px margin | near screen edges | components/ui/ContextMenu.tsx:112-134
- Menu opens as bottom sheet instead of floating menu | touch pointer / small screens | components/ui/ContextMenu.tsx:79-86,243-255
- Menu entry animation class `klanker-menu-enter` on open | desktop menu | components/ui/ContextMenu.tsx:264
- Keyboard: ArrowDown/ArrowUp cycle through items skipping separators and disabled | menu open | components/ui/ContextMenu.tsx:144-151,160-169
- Keyboard: Enter activates highlighted item | menu open | components/ui/ContextMenu.tsx:170-173
- Keyboard: Escape closes | menu open | components/ui/ContextMenu.tsx:161-163
- First selectable item auto-focused on open | menu open | components/ui/ContextMenu.tsx:107-110,136-139
- Hover moves the active highlight | menu open | components/ui/ContextMenu.tsx:220
- Click outside, window blur, window resize, or scroll dismisses the menu (scroll dismissal disabled in sheet mode) | menu open | components/ui/ContextMenu.tsx:175-193
- Danger items red-tinted with red hover wash | danger entries | components/ui/ContextMenu.tsx:208-209
- Disabled items 45% opacity, not-allowed cursor, unclickable | disabled entries | components/ui/ContextMenu.tsx:206-207
- Shortcut hints rendered as tiny kbd at row end | items with shortcut | components/ui/ContextMenu.tsx:234
- Icon column only rendered when at least one item has an icon | mixed menus | components/ui/ContextMenu.tsx:196-199,228-232
- Separators render as thin hairlines | separator items | components/ui/ContextMenu.tsx:202-203
- Sheet rows get 44px min touch height | bottom-sheet variant | components/ui/ContextMenu.tsx:226
- Native browser context menu suppressed app-wide EXCEPT in text inputs/textareas/contenteditable or when text is selected (native menu kept there) | everywhere | components/ui/ContextMenu.tsx:88-98
- Menu itself immune to context-menu re-triggering | menu open | components/ui/ContextMenu.tsx:250,263


## PowerComposer.tsx — input area

- Multiline auto-growing textarea with placeholder naming the speaker | always | components/PowerComposer.tsx:753-763
- Taller "hero" input surface (min-h-20) | centered start screen (`hero` prop) | components/PowerComposer.tsx:762
- Enter sends the message (Shift+Enter newline; IME-composition Enter ignored) | desktop/fine pointer | components/PowerComposer.tsx:432-444
- Enter does NOT submit on coarse/touch pointer (newline instead, send via button) | phone/tablet width/pointer | components/PowerComposer.tsx:432-440
- Sent text clears from composer; failed/rejected send restores the draft (unless user typed new text) | on submit | components/PowerComposer.tsx:454-480
- Draft syncs to parent only on blur/unmount/chat switch/submit, not per keystroke | internal behaviour | components/PowerComposer.tsx:166-192
- Drag-and-drop files onto composer; border turns accent while dragging over | desktop drag gesture | components/PowerComposer.tsx:698-717
- Paste handler on textarea (paste images/files) | on paste | components/PowerComposer.tsx:108,760
- Hidden multi-file input; paperclip button opens file picker | always | components/PowerComposer.tsx:752,810-812
- Attachment chips above input: image thumbnails (or paperclip icon), truncated filename, byte size | when files attached | components/PowerComposer.tsx:720-736
- X button per attachment chip removes it (44px touch target, smaller on desktop) | per attachment | components/PowerComposer.tsx:729-731
- Red error line `role="alert"` explaining why a picked file was rejected | when a file pick failed | components/PowerComposer.tsx:719
- Slash-command popup listing /retry /undo /compress /plan /fork /clear plus agent-exposed commands, each with help text and hint | when input starts with `/` and has no space | components/PowerComposer.tsx:24-45,738-744
- Klanker's own commands win over same-named agent commands in the popup | always | components/PowerComposer.tsx:37-44
- @-mention autocomplete popup: files, memories, skills, personas (personas pinned first, labeled "specialist" pill; current persona and non-accepting personas excluded), max 8 rows, debounced 200 ms | when input ends with `@…` | components/PowerComposer.tsx:343-390,745-749
- Mention rows show kind badge (file/memory/skill uppercase text, persona as accent "specialist" pill) | in mention popup | components/PowerComposer.tsx:746-748
- ArrowUp/ArrowDown cycle popup selection; Enter/Tab picks highlighted row; highlighted row shaded | popup open | components/PowerComposer.tsx:409-428
- Escape closes popup and clears a lone partial slash command | popup open | components/PowerComposer.tsx:410-415
- Enter on an already-complete slash command sends instead of re-choosing | popup open | components/PowerComposer.tsx:407-408
- Choosing /compress or a hinted command inserts it with trailing space for arguments | on choose | components/PowerComposer.tsx:391-397
- External `klanker:insert-mention` / `klanker:composer-set` window events insert @mention or replace text and refocus | programmatic, e.g. from other UI | components/PowerComposer.tsx:312-339
- Composer border highlights on focus-within | always | components/PowerComposer.tsx:717

## PowerComposer.tsx — send / stop / steer button

- Round accent send button with up-arrow | draft or attachments present, idle | components/PowerComposer.tsx:672-681
- Dimmed disabled-outline send button (cursor-default) | empty input, idle | components/PowerComposer.tsx:682-691
- Send button becomes steer button (same arrow, sends steer into running turn) | while a turn is loading and text present | components/PowerComposer.tsx:454-461,663-671
- Solid filled square stop button replaces send when watching a running turn with empty input | while running/observing and no draft | components/PowerComposer.tsx:652-662
- Send/steer disabled while `sendHold` | transient state | components/PowerComposer.tsx:675
- Buttons 40px touch, 32px desktop | responsive | components/PowerComposer.tsx:659

## PowerComposer.tsx — voice input

- Mic button starts dictation/recording; pulses red while recording or transcribing | when voice available | components/PowerComposer.tsx:825-834
- Live browser speech recognition streams interim+fina transcript directly into the composer text, auto-restarts after silence gaps | SpeechRecognition lane (no backend STT configured) | components/PowerComposer.tsx:504-545
- MediaRecorder lane records audio, uploads for backend transcription, appends result into draft | backend STT lane | components/PowerComposer.tsx:557-598
- Recording badge: red pulsing dot plus live m:ss elapsed timer pill | while recording | components/PowerComposer.tsx:802-806
- Mic button dimmed and not-allowed with German tooltip "Spracheingabe ist auf diesem Host nicht konfiguriert" | host reports STT not configured and no browser SR fallback | components/PowerComposer.tsx:646-651,829-831
- Note line "microphone unavailable" | insecure context / no getUserMedia / no MediaRecorder | components/PowerComposer.tsx:553-556,612
- Note line "voice transcription unavailable" / error message, falls back to browser lane | backend transcription fails | components/PowerComposer.tsx:589-597
- German notes "recording…", "listening…", "Transkribiere...", "Aufnahme fehlgeschlagen" during the flow | transient states | components/PowerComposer.tsx:543,582,602,572
- Status note text truncates next to buttons, auto-clears after 4 s, full text in tooltip | note/steerNote present and not recording | components/PowerComposer.tsx:301-305,807-809
- steerNote shown in the same slot | parent supplies steering status | components/PowerComposer.tsx:807-808
- Voice lane choice (backend vs browser) probed once per mount, persisted in localStorage | internal | components/PowerComposer.tsx:215-236
- Recording stops and cleans up on unmount | internal | components/PowerComposer.tsx:307-310,492-499

## PowerComposer.tsx — strip row & live voice entry

- Composer strip bottom row: mode picker + model picker left, attach/live-voice/mic/send right, single row collapsing by container width | always | components/PowerComposer.tsx:769-801
- AudioLines live-voice button opens the live voice overlay | only when `onOpenLiveVoice` supplied | components/PowerComposer.tsx:813-824
- AgentModePicker rendered in strip: ACP modes for ACP providers, three plain turn-permission modes otherwise | depending on provider type | components/PowerComposer.tsx:770-784

## AgentModePicker.tsx

- Icon-only round trigger showing only the active permission mode's icon, tooltip "Permissions: {mode}" | always when modes exist; hidden entirely if none | components/AgentModePicker.tsx:29,43-56
- Trigger tinted amber with border | active mode is full/bypass permission level | components/AgentModePicker.tsx:50-52
- Trigger dimmed, cursor-not-allowed, tooltip "Host offline — mode switching is read-only" | host offline/disabled | components/AgentModePicker.tsx:47,53
- Popover (dropdown up on desktop / bottom sheet on touch) titled "Permissions" | on trigger click | components/AgentModePicker.tsx:34-41
- Menu rows: mode icon, label, small hint line; bypass modes in amber; checkmark on the active one | popover open | components/AgentModePicker.tsx:59-92
- Clicking active mode's row closes without change | popover open | components/AgentModePicker.tsx:70-73
- Larger tap targets (min-h-11) on touch, compact on desktop | responsive | components/AgentModePicker.tsx:74

## ProviderModelPicker.tsx — trigger pill

- Pill trigger: vendor badge icon + model/agent label + chevron; "Auto" when nothing picked | always | components/ProviderModelPicker.tsx:238-287
- ACP picks display "Agent · Model" in monospace; agent prefix and vendor icon drop out on narrow strips (container query ~480px) | ACP provider active, narrow composer strip | components/ProviderModelPicker.tsx:257-269
- Effort word tag after model name; becomes a 4-bar signal-strength SVG icon when strip is narrow | effort/reasoning/thinking level active | components/ProviderModelPicker.tsx:71-81,270-275
- Effort tag suppressed when discovery name already carries the variant word | named variants like "Qwen3 Max" | components/ProviderModelPicker.tsx:353-356
- Bordered speed badge (e.g. ultrafast) permanently on pill with tooltip "speed: {speed}" | non-standard execution speed active | components/ProviderModelPicker.tsx:246-247,276-284
- Refresh-cw icon inside pill | provider rows are stale/offline cache | components/ProviderModelPicker.tsx:256
- Pill dimmed but still clickable; tooltip "Host offline — … (read-only)" | host offline | components/ProviderModelPicker.tsx:243,249-251
- Full `provider:model` wire id in trigger tooltip | always | components/ProviderModelPicker.tsx:260-263

## ProviderModelPicker.tsx — popover/sheet

- Search input "Search models or agents…", autofocused on open (not in touch sheet mode), cleared on reopen | popover open | components/ProviderModelPicker.tsx:154-163,360-375
- Enter in search commits typed text as a free model id | search yields no match | components/ProviderModelPicker.tsx:368-374,288-291
- "no match — enter keeps it as a free id" hint | empty search result | components/ProviderModelPicker.tsx:481
- Free id blocked with "{provider} needs its required key — configure it in settings" | typed id needs unconfigured provider | components/ProviderModelPicker.tsx:478
- Refresh providers button next to search | when refresh callback supplied | components/ProviderModelPicker.tsx:376-387
- "This chat / Helpers" segmented toggle — picks apply to the helper model instead of the chat | helper picking enabled | components/ProviderModelPicker.tsx:341-358
- First row "Auto" (or "Same as this chat" in helper mode) clears the pick | not searching | components/ProviderModelPicker.tsx:391-406
- Offline banner "Host offline — showing cached models / no cached models" + "Read-only until the host reconnects." | host offline or stale cache | components/ProviderModelPicker.tsx:408-413
- "favorites" section with starred rows first | favorites exist, not searching | components/ProviderModelPicker.tsx:415-420
- "MODELS" section: collapsible provider group headers with name, error text, "N models" count chip, rotating chevron; auto-expands group holding the active pick | browsing | components/ProviderModelPicker.tsx:430-464
- "CODING AGENTS · ACP" section: agent group headers with vendor badge, ACP chip, model count, chevron | ACP agents installed | components/ProviderModelPicker.tsx:467-472
- Agent rows without cached models show "Load models" button or spinning "Loading…" badge (auto-probe, 12 s timeout) | unprobed agent | components/ProviderModelPicker.tsx:163-186
- Provider error line in red inside a group/agent section | probe error | components/ProviderModelPicker.tsx:449
- Model rows: checkmark for active, vendor badge, display label, dimmed raw wire id second line when it differs and is long/compound | always in list | components/ProviderModelPicker.tsx:37-64 of renderRow (file lines 559-583)
- Row tooltip shows "label — provider:model"; offline tooltip adds "(read-only)" | hover | components/ProviderModelPicker.tsx:588-590
- Effort-variant families collapse into one row (base label + current effort tag); click activates remembered/medium/first variant | suffixed effort families like swe-2-1-low/medium/high | components/ProviderModelPicker.tsx:637-680
- Per-row star/unstar button; hollow star invisible until row hover on desktop, always visible on touch; filled when starred | every row | components/ProviderModelPicker.tsx:619-630
- Per-row chevron-right drill button "Thinking and speed for {id}" | rows with effort/thinking/speed capabilities | components/ProviderModelPicker.tsx:543-557
- Right-click (desktop) or long-press (touch) on a row opens context menu with thinking levels then speed levels, sections separated by rules | desktop / touch | components/ProviderModelPicker.tsx:502-516,488-490
- In-place drill view inside popover: back row "← model", "thinking" and "speed" section headers, level rows with checkmark on effective level | drill open | components/ProviderModelPicker.tsx:1026-1037,520-540
- Thinking levels: off/low/medium/high for LLM rows; agent-probed thought levels and speed list for ACP rows | drill open | components/ProviderModelPicker.tsx:419-462
- Changing capability on the active row patches options in place; on other rows activates that model with merged options | drill selection | components/ProviderModelPicker.tsx:378-388
- Search results: one flat ranked list under "RESULTS" header, provider badge chips replacing group headers | typing in search | components/ProviderModelPicker.tsx:204-206,422-429
- Empty states: "no providers", "host offline — no cached models", "no match — host offline, free ids are read-only" | respective conditions | components/ProviderModelPicker.tsx:474-483
- Footer row "+ Manage providers & agents" closes popover and opens settings | always | components/ProviderModelPicker.tsx:1039-1050
- Popover opens upward in composer placement, downward in header; becomes bottom sheet on touch devices | placement/device | components/ProviderModelPicker.tsx:299
- Execution host section at popover top: "Execution device" label, online-dot chips per host, "switching…" indicator, note line | more than one host exists | components/ProviderModelPicker.tsx:305-339
- All rows/buttons disabled-dimmed with read-only tooltips while host offline | offline | components/ProviderModelPicker.tsx:265-266,589,621

## HostPicker.tsx

- Header variant: pill button with online dot (accent=online, dim=offline), monitor icon, host label | desktop header placement | components/HostPicker.tsx:84-109
- Composer variant: slimmer 28px pill with chevron | composer strip placement | components/HostPicker.tsx:41-68
- Compact variant: 44px icon-only round button with corner presence dot | mobile topbar | components/HostPicker.tsx:69-83
- Label shows "switching…" while rebind in flight | switching | components/HostPicker.tsx:65,107
- Trigger disabled, dimmed, tooltip "{text} — switch after the run ends" | run active/lease locked | components/HostPicker.tsx:39,44-45
- Popover header "chat host · {binding state}" | open | components/HostPicker.tsx:125-127
- Host rows: checkmark on bound host, presence dot, label, right-side tags "this device"/role/"offline" plus "· running" when leased | open | components/HostPicker.tsx:155-169
- Replica groups get an uppercase "replicas · {uid}" group header | multiple replica rows share uid | components/HostPicker.tsx:131-135
- Offline rows dimmed and unclickable; selected row unclickable | open | components/HostPicker.tsx:142,151-153
- Empty state "no member hosts" | no rows | components/HostPicker.tsx:175-177
- Note line (checkpoint progress/switch result/refusal) in popover footer AND floating below the closed chip | note present | components/HostPicker.tsx:179-183,188-192
- Compact mobile menu rows are 44px tall | mobile | components/HostPicker.tsx:148

## TopicField.tsx

- Animated pixel-cell canvas: drifting noise field of glowing glyphs | always visible | components/TopicField.tsx:29-35,146-160
- Bright lights at fixed positions per node id; running nodes pulse with expanding rings, done nodes steady bright, waiting nodes slow-breathe, failed nodes flicker, idle dim | per node state | components/TopicField.tsx:52-63
- "Tide" of finished work rising from the left proportional to done/total ratio, soft wavy edge | as nodes complete | components/TopicField.tsx:38-51
- Field brightens around the mouse cursor (glow follows pointer, decays) | pointer moves over | components/TopicField.tsx:151-155,164-170
- Hovering near a node shows a label chip with the node's name bottom-left | pointer near node | components/TopicField.tsx:240-244
- Clicking while hovering a node opens it (cursor-pointer) | onOpen supplied and node under cursor | components/TopicField.tsx:236-237
- Animation pauses when offscreen (IntersectionObserver) or tab hidden; static frame under prefers-reduced-motion | special conditions | components/TopicField.tsx:110,196-214
- Higher frame rate while glowing (60fps vs 30fps) | pointer active | components/TopicField.tsx:166
- Canvas re-renders sprite sheet in theme ink color, caps at 2x devicePixelRatio | theme/HiDPI | components/TopicField.tsx:124-135

## LiveVoiceOverlay.tsx

- Full-screen modal overlay: dark 65% backdrop, sheet bottom-anchored rounded-top on phone, centered rounded card on desktop | live voice open | components/LiveVoiceOverlay.tsx:18-20
- Backdrop click dismisses the overlay | always | components/LiveVoiceOverlay.tsx:19
- Header: "Live voice" title with subtitle "overlay on the Main-Klanker stream" | always | components/LiveVoiceOverlay.tsx:22-24
- X close button in header | always | components/LiveVoiceOverlay.tsx:26-28
- VoicePanel body (voice toggle, STT configuration status, settings shortcut) in scrollable area | always | components/LiveVoiceOverlay.tsx:30-38
- Sheet max height 86vh | phone | components/LiveVoiceOverlay.tsx:20


## Message list / scrolling (ChatConsole.tsx)
- Auto-scrolls to bottom on new messages while user is pinned to bottom | always, unless user scrolled up | ChatConsole.tsx:225-227
- Empty chat stays top-aligned instead of scrolling to bottom | when 0 messages | ChatConsole.tsx:220-223
- Scroll position shifts with container resizes so content stays stable | when rows grow/shrink (ResizeObserver) | ChatConsole.tsx:229-251
- "jump to latest" floating pill button | when user scrolled up in a non-empty chat | ChatConsole.tsx:846-850
- Scrolling near the top auto-loads the next window of older messages | when scrollTop < 48 and messages hidden | ChatConsole.tsx:721
- "Show earlier messages ({count} hidden)" pill button | when messages exceed the bounded render window (default 80) | ChatConsole.tsx:726-735
- Scroll anchor preservation when older messages expand (viewport does not jump) | on expandEarlier | ChatConsole.tsx:274-280
- Steer injection rows (small "steer" label + injected text, max 6 kept) | when steer events stream in for this session | ChatConsole.tsx:736-745
- Temporary-chat note strip | when messages exist and temporaryNote provided | ChatConsole.tsx:746
- Job-chat empty state "The specialist is starting. The conversation appears here." | empty job (a2a-) session | ChatConsole.tsx:747-748
- Rich empty state node | empty chat with emptyState prop | ChatConsole.tsx:749-750
- Fallback empty state: bot avatar circle + "Klanker is standby." + "Send a message. The reply streams back here." | empty chat without emptyState | ChatConsole.tsx:751-760
- Topic banner strip with mission title and "← Orchestrator" back button | inside a topic session | ChatConsole.tsx:641-652
- "approval N of M" queue strip | when a pending approval exists in a queue of >1 | ChatConsole.tsx:653-657

## Composer behaviour (ChatConsole.tsx)
- Enter submits, Shift+Enter newline; Enter inserts newline on coarse-pointer (touch) devices | textarea keydown | ChatConsole.tsx:522-535
- IME composition does not submit | while composing | ChatConsole.tsx:522-535
- Sending while a turn is running injects the text as a steer instead of a new message | when isLoading | ChatConsole.tsx:426-429
- "steered" / error note shown for 4 s after steer attempt | after steer success/failure | ChatConsole.tsx:376-407
- Slash command /fork (dispatches fork-session event, no bubble) | exact text "/fork" in a session | ChatConsole.tsx:434-438
- Slash command /clear (dispatches clear-chat event) | exact text "/clear" | ChatConsole.tsx:439-443
- Slash commands /retry, /undo, /compress (optionally with a number) sent as trace commands, never user bubbles | regex match | ChatConsole.tsx:388,445-449
- Attach-only send synthesizes "attached N file(s)" text | files with empty text | ChatConsole.tsx:455
- Oversized long text auto-bundled into a text attachment | when bundleOversizedMessage triggers | ChatConsole.tsx:451-454
- Pasted image/file clipboard items become attachment chips | paste with files | ChatConsole.tsx:498-504
- Long pasted plain text becomes a named paste-N.txt attachment instead of inline text | when shouldBundlePastedText | ChatConsole.tsx:505-511
- Drag-and-drop files onto the form attach them | drop event | ChatConsole.tsx:513-518
- File validation problem text surfaced in composer (fileProblem) | rejected files | ChatConsole.tsx:484
- Composer refocuses on "klanker:focus-composer" window event without scrolling | event fired | ChatConsole.tsx:382-386
- Composer hidden/disabled send when sendHold; draft restored when send rejected | sendHold prop / false return | ChatConsole.tsx:430,422
- Stop available also when remoteActive (turn running on another device) | canStop wiring | ChatConsole.tsx:612

## Message bubbles (ChatConsole.tsx MessageBubble)
- User bubbles right-aligned rounded box; assistant full-width unboxed | per role | ChatConsole.tsx:1125-1126,1257-1262
- Speaker label "USER" or actor displayName/username + user icon on own messages | user messages | ChatConsole.tsx:1128-1132
- Bot icon + persona name on assistant messages | assistant messages | ChatConsole.tsx:1133-1137
- Localized timestamp per message | always | ChatConsole.tsx:1140
- Hover-only action bar on desktop (copy, regenerate, fork, speak, details) | md+ hover/focus-within; always visible on touch (hover:none) and with bigger hit targets | ChatConsole.tsx:1142
- Copy message button | messages with content | ChatConsole.tsx:1143-1150
- Regenerate button (resends previous user message via /retry) | only on the latest assistant answer, not while loading | ChatConsole.tsx:790,1151-1161
- Fork-from-here button (message-index fork) | when active session and ordinal exists | ChatConsole.tsx:573-579,1162-1172
- Speak message button; icon pulses while speaking; disabled during speak | messages with text | ChatConsole.tsx:1173-1184
- Message details (info) button + popover with Model / Duration / Tokens / Cost / Whole-chat totals | assistant messages with telemetry | ChatConsole.tsx:1185-1253
- Popover × close button | popover open | ChatConsole.tsx:1205-1212
- Popover scrolls into view when opened near bottom edge | on open | ChatConsole.tsx:1049-1051
- Inline telemetry line (model · duration · tokens · cost) under every assistant message | when "always show telemetry" pref enabled | ChatConsole.tsx:1320-1329
- Right-click context menu on any bubble: Copy Markdown / Fork from here / Regenerate / Read aloud (disabled states per availability) | contextmenu gesture | ChatConsole.tsx:1105-1123,1125
- Context menu extra entry "Message details — <metrics summary>" (e.g. "1.2s · 4.3k tok · $0.0123") | assistant messages with telemetry | ChatConsole.tsx:1112-1121
- Attachment chips with image thumbnail when image is in cache, paperclip otherwise | messages with attachments | ChatConsole.tsx:1264-1276
- ThinkingAccordion above answer when think content / live thought exists | assistant reasoning | ChatConsole.tsx:1277-1279
- Error turn rendering: red box with content; "Continue here" take-over button inside | message.error; take-over when ownerOffline (host offline) | ChatConsole.tsx:1280-1293
- Empty streaming bubble shows TurnStatusInline ("Thinking…" or live status) | streaming, no content yet | ChatConsole.tsx:1294-1295
- While streaming, unclosed trailing think-only output hides the body | think open without body | ChatConsole.tsx:1297
- Plain user text in sans font, assistant in MarkdownMessage | per role | ChatConsole.tsx:1296-1303
- Live activity line under a streaming bubble: pinging accent dot + pulsing status text | streaming with content and streamStatus | ChatConsole.tsx:1313-1318
- Reaction chips (emoji + aggregate count, actors in tooltip) | messages with reactions | ChatConsole.tsx:1330-1345
- "thinking..." pulsing placeholder header with persona mark before first token | loading, no streaming bubble | ChatConsole.tsx:829-841
- Remote-turn indicator: same thinking UI when another device runs the turn | remoteActive and last message is user's | ChatConsole.tsx:829

## Interrupted turns (ChatConsole.tsx InterruptedNote)
- Note text "Stopped." / "Interrupted by a restart." / "The usage limit is reached." / "The answer broke off." | message.interrupted variant | ChatConsole.tsx:966-969
- "Continues by itself at HH:MM." line | usage-limit interrupt with server continue time | ChatConsole.tsx:970-972
- Server-polled resume time, retried up to 3 times | limit interrupts | ChatConsole.tsx:950-963
- Optional reason line | message.reason present | ChatConsole.tsx:973
- "Continue" / "Continue now" button (bigger hit area on touch) | on the last interrupted message in an active session | ChatConsole.tsx:975-979
- "Not by itself" button cancelling the automatic resume | when resume time set | ChatConsole.tsx:980-985

## Thinking accordion (ThinkingAccordion.tsx)
- Collapsed by default; click toggles open/closed with chevron rotation | always | ThinkingAccordion.tsx:51-61
- Header label "thinking", with trailing "…" while streaming | streaming state | ThinkingAccordion.tsx:59
- Elapsed seconds timer (0.1 s resolution) ticking once per second | while streaming | ThinkingAccordion.tsx:29-39,60
- Timer pauses while the tab is hidden and refreshes on visibility return | hidden tab | ThinkingAccordion.tsx:30,34
- Final elapsed time frozen when stream ends | streaming ends | ThinkingAccordion.tsx:25-27
- Open panel auto-scrolls to bottom as new thought text streams in | open + streaming | ThinkingAccordion.tsx:41-45
- Scrollable body capped at max-h-48 | open | ThinkingAccordion.tsx:62-69
- aria-expanded / aria-label "Toggle thinking" | always | ThinkingAccordion.tsx:54-55

## Tool timeline (ToolTimeline.tsx / ToolTimelineRows.tsx)
- Collapsible "Tool timeline" section per turn; hidden entirely for zero-tool conversational replies | no non-llm steps | ToolTimeline.tsx:223-226
- Header: chevron + hammer icon + scope label + step count ("{count} step(s)") | any tool activity | ToolTimeline.tsx:229-233
- Usage meter "N tok · $cost · model" in header right | usage with tokens | ToolTimeline.tsx:234-238
- Open by default while the turn streams, closed for finished turns | defaultOpen | ToolTimeline.tsx:217-220, ChatConsole.tsx:587-589,768
- Rows capped to the last 80 steps | always | ToolTimeline.tsx:223
- Agent todo list panel extracted from todo_list tool result above the rows | todo_list step present | ToolTimeline.tsx:240-242
- Live panel switches to stored turn once stored data is at least as complete | after turn persists | ChatConsole.tsx:583-589
- Timeline for a turn renders above its assistant bubble; target bubble gets the live panel | per turn grouping | ChatConsole.tsx:767-769
- Orphan timeline rendered below the messages when target outside render window | long chats | ChatConsole.tsx:828
- Per-row expandable <details> rows: humanized tool label, truncated arg detail (path/query/url/command…), status word, duration ms | every row | ToolTimelineRows.tsx:189-206
- Human-readable labels for ~70 known tools ("Read file", "Web search", "Ask you"…) | known tool ids | ToolTimelineRows.tsx:5-78
- Unknown dotted tool ids humanized ("mcp.foo.bar-baz" → "Foo: bar baz") | unknown tools | ToolTimelineRows.tsx:100-105
- Envelope tools (call_job/load_schema/clarify) display the real inner module name | envelope tools | ToolTimeline.tsx:34-71
- Detail preview clipped at 60 chars with ellipsis | rows | ToolTimelineRows.tsx:82-96
- Row icons: spinning dashed circle while running, X on error, diff icon for file edits, check otherwise | per status/kind | ToolTimelineRows.tsx:177-182
- Spin animation on running rows (animate-spin) | running | ToolTimelineRows.tsx:178
- Opened row shows raw tool id, args, result and error in <pre> blocks | expanded | ToolTimelineRows.tsx:202-205
- File edit rows show "+added −removed" plus diff in result | file_edit events | ToolTimeline.tsx:163-165
- LLM rows show "N in / N out · $cost" but are excluded from the visible rows | llm events | ToolTimeline.tsx:166-167,223
- Persona ask/handoff rows render as dedicated card: "Ask specialist"/"Hand over to specialist", from → to, status pill, expandable summary | persona.ask/persona.handoff | ToolTimelineRows.tsx:160-175,193
- Live stream error rows titled "stream error" | error events | ToolTimeline.tsx:200-202

## Approvals (ApprovalReview.tsx / ChatConsole.tsx)
- Approval card pinned above the transcript | pending approval exists | ChatConsole.tsx:658-670, ApprovalReview.tsx:130
- Header "Approval", with remote variant "· remote turn on <host> paused — decide here to resume" | approval from remote device | ApprovalReview.tsx:131-135
- Command preview: "$ argv" lines, cwd footer, risk badge low/medium/high (green/amber/red) | command-kind preview | ApprovalReview.tsx:20-49
- Diff preview: file path header, syntax-highlighted unified diff scrollable to max-h-72 | diff-kind preview | ApprovalReview.tsx:68-95
- "truncated" amber badge | truncated diff | ApprovalReview.tsx:74-76
- "diff unavailable: <error>", "binary file — no text diff", "no diff content" fallback texts | error/binary/empty diffs | ApprovalReview.tsx:78-92
- Fallback plain-text summary when no rich preview (older spokes), prefixed with specialist name when the ask belongs to a job turn | no preview | ApprovalReview.tsx:124-127,150-154
- Specialist name prefix resolved from mission jobs | approval session matches a job | ApprovalReview.tsx:119-127
- decideError line under the preview | decide failure | ApprovalReview.tsx:161
- "Deny", "Allow once", "Allow always" buttons, all h-11, disabled while deciding | always | ApprovalReview.tsx:163-189
- "Allow always" tooltip "Allow and do not ask again for this" | hover | ApprovalReview.tsx:184

## Delegation chips (DelegationChips.tsx)
- Status pill per chip: done (green), failed (red), blocked (amber), queued/live (accent) | per dispatch state | DelegationChips.tsx:9-21,93-95
- Live chips pulse their icon | live status | DelegationChips.tsx:20
- Chip row: chevron, status icon, pill, specialist name, clipped title, elapsed heartbeat (s/m/h), workspace tag | always when rows exist | DelegationChips.tsx:90-100
- Click or Enter/Space toggles chip expansion | keyboard + click | DelegationChips.tsx:81-87
- Terminal chips auto-collapse and heartbeat stops | done/failed/canceled/orphaned | DelegationChips.tsx:214-226
- Expanded card: step summary line + mission/job/run id pills | open chip | DelegationChips.tsx:101-108
- "inspect" button (opens the dispatch session) | expanded, always | DelegationChips.tsx:110-118
- "cancel" red button | expanded, non-terminal with cancelable id | DelegationChips.tsx:119-129
- "approve" and "reply" buttons | expanded, blocked/waiting dispatch | DelegationChips.tsx:130-151
- Chips for jobs already rendered as JobRows in this chat are suppressed (with refresh-wait to avoid flash) | own-chat jobs | DelegationChips.tsx:186-207
- Chips hidden inside job (a2a-) chats | jobChat | ChatConsole.tsx:813
- Job list refreshes every 8 s while chips visible | always | DelegationChips.tsx:189

## Chat cards & job rows (ChatCards.tsx)
- Route card: "Created topic"/"Attached topic" pill + workspace label + mission title + "Open chat" button | routing message in orchestrator chat | ChatCards.tsx:34-50
- Job results card: one expandable row per finished/failed job with chevron rotation, status dot, specialist, title, status word | jobResults message | ChatCards.tsx:52-79
- Expanded job result shows full text + "Open conversation" button | row expanded | ChatCards.tsx:68-75
- JobRows: live dot colors running(pulsing green)/waiting(amber)/done(grey)/failed(red)/idle(muted) | open jobs of this chat | ChatCards.tsx:13-19,129
- TopicField mini-map visualization with "{done} of {total} jobs finished" label; clicking a node opens its conversation | jobs active | ChatCards.tsx:114-122
- Job row status text variants: "waiting for your approval", "asks <name>: <text>", "starting", humanized current tool label, or status word | per job state | ChatCards.tsx:133-140
- Job age in s/m/h per row | always | ChatCards.tsx:142
- Message icon appears on row hover | hover | ChatCards.tsx:143
- Stop-job button (CircleSlash, red on hover) | open jobs | ChatCards.tsx:144-159
- Cancel error shown in red role=alert line | cancel failure | ChatCards.tsx:163
- Job rows poll faster (2.5 s) while expanded/open, 8 s otherwise | job activity | ChatCards.tsx:106
- Clicking a job row opens its conversation | click | ChatCards.tsx:130

## Checkpoint card (CheckpointCard.tsx)
- German-labelled interactive card "Round N · Checkpoint" (or stall state) with productive rounds/stall/quantum line | checkin status or stall ≥ 2 during streaming | CheckpointCard.tsx:63-78, ChatConsole.tsx:770-774
- Buttons "Weiter (+Quantum)" and "Abschließen" inject steering text; show "…" while pending, disable during pending | interactive checkpoint | CheckpointCard.tsx:79-92
- Steer failure error line in red | action error | CheckpointCard.tsx:93
- "Compacted Nx" accent pill | compaction count > 0 | CheckpointCard.tsx:52,74
- Non-interactive variant: compact pill "Round N · Stall X/Progress OK · Auto-extending", expandable for quantum/productive/stall details | auto-extending rounds | CheckpointCard.tsx:43-60
- Steer note "finishing" vs "steered" fed back into the composer note | after action | ChatConsole.tsx:417
- Card only rendered on the live-streaming bubble | streaming checkpoint | ChatConsole.tsx:770

## Artifact strip (ArtifactStrip.tsx)
- Image artifacts render inline preview (max-h-64/80), lazy-loaded | image artifacts | ArtifactStrip.tsx:149-161
- Click image opens the blob in a new tab (cursor-zoom-in; cursor-wait while loading) | loaded image | ArtifactStrip.tsx:142-148
- "loading…" pulsing placeholder box | while blob fetch runs | ArtifactStrip.tsx:162-164
- Caption row: filename, human size, download button | loaded image | ArtifactStrip.tsx:166-170
- Non-image artifacts render compact file chip with type icon (video/audio/pdf/generic), name, size, download button | file artifacts | ArtifactStrip.tsx:175-201
- Loud error box "Artifact unavailable: <name>" with warning icon + retry button — never a silent broken frame | blob load failure or unroutable ref | ArtifactStrip.tsx:104-126,132-139
- Retry button refetches the artifact | error state | ArtifactStrip.tsx:114-123
- Download button: spinner pulse while busy, red failure border + "Download failed — click to retry" tooltip | per download state | ArtifactStrip.tsx:75-99
- Download uses authenticated fetch + object-url anchor (works in desktop app with bearer secret) | always | ArtifactStrip.tsx:59-73
- Strip renders nothing when artifact list empty/invalid | no valid refs | ArtifactStrip.tsx:214-215
- FileList export: plain rows without image loading | many-file lists | ArtifactStrip.tsx:205-211

## Orchestrator surface / responsive (ChatConsole.tsx)
- Orchestrator command surface replaces the linear transcript: centered column, avatar + title + subtitle header, composer as hero | orchestratorSurface set | ChatConsole.tsx:672-708
- On phone width the orchestrator column top-aligns with safe-area-aware padding instead of centering | max-md | ChatConsole.tsx:675
- Delegation chips and inline turn status render inside the orchestrator shell | loading/delegations | ChatConsole.tsx:686-705
- Composer hero mode in orchestrator surface | orchestratorSurface | ChatConsole.tsx:609



## OrchestratorWorkspacesView.tsx
- "Workspaces" heading with FolderKanban icon | always in orchestrator workspaces view | OrchestratorWorkspacesView.tsx:41-44
- Subtitle "Manage workspaces, sharing, and folder access." | always | OrchestratorWorkspacesView.tsx:45
- Plus icon button "Add workspace" (aria + tooltip) | always | OrchestratorWorkspacesView.tsx:47-56
- Workspace card per workspace with truncated label/id | one per workspace | OrchestratorWorkspacesView.tsx:62-68
- "active" uppercase pill badge | only on the active workspace card | OrchestratorWorkspacesView.tsx:69-73
- Home icon labelled "Home workspace" | only for home workspace | OrchestratorWorkspacesView.tsx:74
- SyncBadge per workspace (sync state chip) | always, per workspace | OrchestratorWorkspacesView.tsx:75
- "Select" text button | only on non-active workspaces | OrchestratorWorkspacesView.tsx:78-87
- Settings2 gear icon button "Workspace settings" | every workspace card | OrchestratorWorkspacesView.tsx:88-97
- Share2 icon button "Share workspace" | only when sharing handler exists | OrchestratorWorkspacesView.tsx:98-109
- Trash2 icon button "Delete workspace", disabled for home workspace | only when delete handler exists; disabled state greys out | OrchestratorWorkspacesView.tsx:110-121
- Wider padding on desktop (`md:p-6`) | desktop width | OrchestratorWorkspacesView.tsx:37

## OrchestratorCommandOrgan.tsx
- "Recent dispatches" section header | when routed dispatch cards exist | OrchestratorCommandOrgan.tsx:89
- Dispatch card with "Created topic"/"Attached topic" action pill | per routed message (last 3, newest first) | OrchestratorCommandOrgan.tsx:90-99
- Workspace label chip inside dispatch card | only when card has workspace_label | OrchestratorCommandOrgan.tsx:100-102
- Truncated mission title inside dispatch card | per dispatch card | OrchestratorCommandOrgan.tsx:103
- "Open chat" button jumping into the routed session | per dispatch card | OrchestratorCommandOrgan.tsx:104-112
- "Latest response" fallback panel showing latest agent reply truncated to 240 chars | only when no dispatch cards but a klanker reply exists | OrchestratorCommandOrgan.tsx:117-127
- "Active topics" collapsible header button with count | when topics exist | OrchestratorCommandOrgan.tsx:135-146
- Rotating chevron animation on topics toggle (rotate -90 when folded) | on fold/unfold | OrchestratorCommandOrgan.tsx:142
- Folded-state dot (amber when any waiting, pulsing green when any running) inside collapsed header | only when topics folded and non-idle | OrchestratorCommandOrgan.tsx:82,145
- Topics fold state persisted in localStorage `klanker.topicsOpen`; default open on desktop, folded on phone width (<768px) | first visit / phone width | OrchestratorCommandOrgan.tsx:32-43
- Pulsing emerald dot for running topic, amber dot for waiting, grey dot for idle | per topic tile | OrchestratorCommandOrgan.tsx:56-58
- Topic tiles (max 6), click opens topic detail | topics open state | OrchestratorCommandOrgan.tsx:163-196
- Right-click context menu on topic tile with topic actions | when onTopicAction handler exists, desktop gesture | OrchestratorCommandOrgan.tsx:170-181
- Workspace label chip on topic tile | when tile has workspace_label | OrchestratorCommandOrgan.tsx:185-189
- "{count} running" chip on topic tile | when running_jobs > 0 | OrchestratorCommandOrgan.tsx:190-194
- "View all topics" button | only when topics open and more than 6 active topics | OrchestratorCommandOrgan.tsx:148-156
- Empty-hint "New instructions automatically create or attach to a topic." | when no active topics | OrchestratorCommandOrgan.tsx:158-161
- Plain (non-button) "Active topics" header | when no topics exist | OrchestratorCommandOrgan.tsx:132-133
- 2-column tile grid on desktop, single column on phone | width-dependent | OrchestratorCommandOrgan.tsx:163
- Larger tap targets on phone (`max-md:min-h-11`) | phone width | OrchestratorCommandOrgan.tsx:139,151,168

## NeedsYouPanel.tsx
- Inbox bell button "Needs you queue" opening popover (44px round on phone, compact bordered on desktop) | always in legacy shell | NeedsYouPanel.tsx:203,8-9
- Warn-coloured count badge on the bell, capped at "99+" | only when open items exist | NeedsYouPanel.tsx:205-212
- Error line in red inside panel | when fetch/action fails | NeedsYouPanel.tsx:91-95
- Empty state "Nothing needs you right now" | when no visible items | NeedsYouPanel.tsx:97-100
- Type pill (uppercase) per item | per queue item | NeedsYouPanel.tsx:105-107
- Item title, truncated | per queue item | NeedsYouPanel.tsx:108
- Relative timestamp ("just now", "Xm", "Xh", "Xd") | per queue item | NeedsYouPanel.tsx:109,14-24
- Recommended-action line | only when item has recommended_action | NeedsYouPanel.tsx:111-113
- "snoozed" uppercase marker | only when item status is snoozed | NeedsYouPanel.tsx:114-116
- Action row: approve (Check icon), reject (X icon), snooze (Clock icon), reply (MessageSquare icon); all disabled while busy | per item in default state | NeedsYouPanel.tsx:141-177
- Reply inline input with placeholder "reply note" replacing action row | after tapping reply | NeedsYouPanel.tsx:117-125
- "send" button, disabled while input empty or busy | during reply state | NeedsYouPanel.tsx:126-138
- Auto-polling refresh every 30s | always while mounted | NeedsYouPanel.tsx:54-57

## AttentionCenter.tsx
- Single bell button "Attention center" (44px round on phone, compact on desktop) | topbar | AttentionCenter.tsx:67,10-11
- Accent total-count badge (action + unread), capped "99+" | when combined count > 0 | AttentionCenter.tsx:69-76
- Separate warn urgent-count badge on opposite corner | when action-required items exist | AttentionCenter.tsx:78-85
- Tab bar: "Action required" (warn count), "Activity" (accent count), "Planned" (no count) | popover open | AttentionCenter.tsx:92-95
- Active tab accent underline animation/inactive transparent border | tab switch | AttentionCenter.tsx:40-44
- Per-tab count pill capped "99+", hidden when zero | per tab | AttentionCenter.tsx:47-56
- Action panel hosts NeedsYouQueue | action tab | AttentionCenter.tsx:97-100
- Activity panel hosts NotificationCenterBody | activity tab | AttentionCenter.tsx:105-108
- Planned panel hosts PlannedList | planned tab | AttentionCenter.tsx:101-104
- Tab bar taller touch targets on phone (`min-h-11` vs `md:min-h-9`) | phone width | AttentionCenter.tsx:40

## NotificationCenter.tsx
- Bell button "Notifications" with unread count badge capped "99+" | legacy direct shell; badge only when unread exist | NotificationCenter.tsx:225-235
- Filter tabs "all" / "unread" | always in feed header | NotificationCenter.tsx:86-101
- "Mark all read" button with CheckCheck icon, disabled when no unread | always in header | NotificationCenter.tsx:103-113
- Gear button "Open notification settings" closing popover first | always in header | NotificationCenter.tsx:114-125
- Red error line | when fetch error | NotificationCenter.tsx:128-132
- Pull-to-refresh gesture with indicator (distance/armed/refreshing) | touch devices, only when onRefresh provided | NotificationCenter.tsx:70,134-139
- Empty state "All caught up" (unread filter) or "No notifications yet" (all filter) | no visible items | NotificationCenter.tsx:140-144
- "refreshing…" subline inside empty state | while loading | NotificationCenter.tsx:143
- Unread dot (accent) per row, transparent when read | per notification row | NotificationCenter.tsx:161-164
- Type label pill mapping types to short tags (approval, reminder, routine, alert, failure, webhook, bg, handoff, system, turn, meet) | per row | NotificationCenter.tsx:9-21,167-169
- Relative time ("just now", "Xm", "Xh", "Xd") per row | per row | NotificationCenter.tsx:170,23-32
- Title bold when unread, dimmed when read | per row | NotificationCenter.tsx:172-174
- Body snippet clamped to 2 lines | only when body present | NotificationCenter.tsx:175-179
- Row click / Enter / Space marks read + navigates + closes popover | keyboard or pointer activation | NotificationCenter.tsx:76-80,152-158
- Per-row "mark read/unread" check button and "dismiss" X button; hidden until hover/focus on desktop, always visible on phone | per row | NotificationCenter.tsx:181-206
- Feed list capped at 60vh with overscroll containment | always | NotificationCenter.tsx:136
- Larger touch targets on phone (`min-h-11` vs `md:min-h-9`) | phone width | NotificationCenter.tsx:38,94,109,159

## CommandPalette.tsx
- Dialog titled "Search and commands" | when palette open | CommandPalette.tsx:122
- Search input autofocused on open, query/selection reset each open | on open | CommandPalette.tsx:48-56,124-130
- Placeholder "Search chats, topics, workspaces and commands…" | input empty | CommandPalette.tsx:144
- ArrowDown/ArrowUp move highlight, Enter invokes highlighted item | keyboard | CommandPalette.tsx:131-142
- Mouse hover moves highlight; click invokes | pointer | CommandPalette.tsx:182-183
- When query empty: max 6 items per section so commands stay visible | empty query | CommandPalette.tsx:90-94
- Filtering matches label + section + keywords substring | typing | CommandPalette.tsx:95
- "Knowledge" omnisearch section | only when query ≥ 2 chars and instance+workspace set | CommandPalette.tsx:149-151
- "Searching memory, files and history…" loading line | omnisearch in flight (250ms debounce) | CommandPalette.tsx:152,67-81
- "Search unavailable" red error line | omnisearch failed | CommandPalette.tsx:153
- "No matches here" empty line | omnisearch finished empty | CommandPalette.tsx:154-156
- Omnisearch result rows with source pill (memory/tree/traces/docs colour-coded), title, snippet clamped to 2 lines, path | per result | CommandPalette.tsx:20-25,157-168
- "No matches" centered message | no filtered command items | CommandPalette.tsx:171
- Section group headers (uppercase) | per section | CommandPalette.tsx:174
- Item rows with ArrowRight icon, truncated label, optional dim hint, optional shortcut kbd chip | per item | CommandPalette.tsx:176-195
- CornerDownLeft enter-arrow icon on the highlighted row | keyboard affordance | CommandPalette.tsx:196
- Disabled items greyed and non-invokable | when item.disabled | CommandPalette.tsx:103,181,184

## PlannedList.tsx
- Error line in red | when action or load fails | PlannedList.tsx:175
- "New entry" row-button with Plus icon | when not currently creating | PlannedList.tsx:180-182
- Inline creation/edit form replacing the row | when creating or editing | PlannedList.tsx:177-178,185-194
- Kind select: "Remind me" / "Do something" / "Watch a page or file" | only in new-entry form | PlannedList.tsx:99-110
- "Address or file" input | only for watch kind | PlannedList.tsx:111-113
- Text textarea auto-growing rows (3 → 8 beyond 160 chars), kind-specific placeholder | form | PlannedList.tsx:114-122
- "How often" select: Once / Every day / Monday to Friday / Every week / Every month (+ "Own rule" when cron) | non-watch kinds | PlannedList.tsx:31-44
- Weekday select | only when repeat weekly | PlannedList.tsx:45-53
- Day-of-month select (1–28) | only when repeat monthly | PlannedList.tsx:54-62
- Date input | only when repeat once | PlannedList.tsx:63-65
- Free-text cron input replacing time input | only when repeat "other" | PlannedList.tsx:66-67
- Time input | all non-watch repeats except "other" | PlannedList.tsx:69
- "Run now" button showing "Running…" while busy | only for routine entries in edit form | PlannedList.tsx:125,193
- Cancel + Save buttons in form | form | PlannedList.tsx:126-127
- Row shows entry text (or watch target or name) clamped to 2 lines | per row | PlannedList.tsx:198
- Meta line joining "Paused" / schedule text or "Watches {what}" / workspace label / "runs on {device}" | per row, conditional parts | PlannedList.tsx:199-205
- Paused rows dimmed (opacity-60) | when row paused | PlannedList.tsx:196
- Red "Last run failed: {summary}" line clamped to 2 lines | when last run status matches fail/error/timeout/undelivered | PlannedList.tsx:207-211,238
- Inline delete confirmation "Delete on all computers?" with Cancel + red Delete (autofocused) replacing icon row | after tapping delete | PlannedList.tsx:213-217
- Pause/Resume icon button (icon flips) | per row | PlannedList.tsx:220-222
- Edit pencil button | per row | PlannedList.tsx:223-225
- Delete trash button | per row | PlannedList.tsx:226-228
- "Nothing is planned" empty state | no rows and not loading | PlannedList.tsx:184
- List capped at 60vh scroll area | always | PlannedList.tsx:176
- 44px touch targets on phone, compact on desktop | phone width | PlannedList.tsx:12-14

## TemporaryChat.tsx
- "Temporary chat" pill switch with dashed-message icon; filled/active style when on | when onChange handler provided | TemporaryChat.tsx:16-32
- Switch uses role=switch with aria-checked | accessibility state | TemporaryChat.tsx:19-21
- Explanation note "Nothing is kept or remembered. This chat is deleted when you leave it." | when temporary mode is on, no external agent | TemporaryChat.tsx:13,33
- Agent variant note "Klanker keeps nothing and deletes this chat when you leave it. {agent} … may keep its own copy." | when on and external agent connected | TemporaryChat.tsx:11-12
- Larger text/touch target on phone (`max-md` classes) | phone width | TemporaryChat.tsx:23,33

## KlankerIntro.tsx
- Full-window launch overlay with block/tile SVG animation | first launch (until `persona.launch.played` stored) | KlankerIntro.tsx:159-170,96-111
- Click anywhere skips the intro | overlay visible | KlankerIntro.tsx:161
- Any keydown skips the intro | overlay visible | KlankerIntro.tsx:149-157
- Fade-out opacity transition (380ms) on exit; instant exit with reduced motion | leaving | KlankerIntro.tsx:146,165-167
- Reduced-motion users see the final still frame instead of animation (700ms then done) | prefers-reduced-motion | KlankerIntro.tsx:51-55
- Aria label "Klanker is starting." on the SVG / "The start animation is playing. Click to skip." on the dialog | assistive tech | KlankerIntro.tsx:79,164
- Intro plays at most once, persisted in localStorage | always after first completion/skip | KlankerIntro.tsx:104-120

## missions/JobTimeline.tsx
- Three lanes: "Live & Blocked" (first job auto-expanded), "Recurring Triggers", "History", each with count pill | always in job timeline | JobTimeline.tsx:226-228,191-193
- Lane empty texts ("no live or blocked jobs." etc.) | lane empty | JobTimeline.tsx:194-196,226-228
- Job row chevron expand/collapse toggle with rotating icon | per job | JobTimeline.tsx:119-130
- Status pill colour-coded (accent done/live, amber blocked/waiting/waiting_input, red failed/canceled/orphaned) | per job | JobTimeline.tsx:11-16,128
- Specialist/persona chip | when job has specialist | JobTimeline.tsx:131
- "trigger" chip with clock icon | recurring trigger jobs | JobTimeline.tsx:132
- Inspect eye icon button | when inspect handler provided | JobTimeline.tsx:133-137
- Red cancel (CircleSlash) button | only for live non-blocked jobs when cancel handler provided | JobTimeline.tsx:138-142
- Step summary/summary subline truncated | when present | JobTimeline.tsx:144-146
- Expanded detail: "brief:" prompt line, red error box with warning icon, turns list, artifact chips with file icons, scrollable result pre block | expanded job, conditional parts | JobTimeline.tsx:147-176
- "no turn entries recorded yet — latest step: X" placeholder | expanded job without turns | JobTimeline.tsx:157-161
- Turn rows independently collapsible, first turn open by default; status pill, clipped title, timestamp | per turn | JobTimeline.tsx:60-75
- Turn detail: body pre block, red error line, per-step rows with wrench icon, step error in red, result preview, step status | expanded turn | JobTimeline.tsx:76-94
- "turn recorded without detailed steps." fallback | expanded empty turn | JobTimeline.tsx:91
- Lane label count in bordered pill | per lane | JobTimeline.tsx:192

## missions/MissionsOverview.tsx
- "Topics" title with subtitle = active workspace label or "all workspaces" | overview header | MissionsOverview.tsx:396-399
- "Refresh" button with spinning-refresh icon (RefreshCw) | header actions | MissionsOverview.tsx:401-403
- Search input "Search topics…" filtering title/goal/next action/workspace/participants/decisions/outcomes/questions | toolbar | MissionsOverview.tsx:407-414,308-327
- "All workspaces" toggle chip (aria-pressed) | toolbar | MissionsOverview.tsx:415-427
- Status filter chips: all/active/waiting/blocked/done/archived; horizontally scrollable strip on phone | toolbar | MissionsOverview.tsx:428-445
- Red error alert box | when any fetch/action error | MissionsOverview.tsx:449
- "loading topics…" line | initial load | MissionsOverview.tsx:450
- "Live Activity" section with count | only when unattached live jobs or pending threads exist | MissionsOverview.tsx:452-453
- Live job row: truncated prompt, status, red cancel button | per unattached live job | MissionsOverview.tsx:455-468
- Pending thread row with "open inbox" arrow button jumping to inbox | per pending a2a thread | MissionsOverview.tsx:470-483
- Sections "Active & Needs You", "Standing & Recurring", "Completed / Archived" each with empty-state texts | overview body | MissionsOverview.tsx:488-526
- Mission card: title (2-line clamp on phone, truncating single line on desktop), task count ("N task(s)"), workspace chip, lock icon when title/status locked, colour-coded status pill | per mission | MissionsOverview.tsx:112-135
- "next: {next_action}" line and up to 4 participant chips | when present | MissionsOverview.tsx:136-143
- "Open chat" button per mission card | when chat handlers exist | MissionsOverview.tsx:145-154
- "Chats" subsection with pill buttons per linked session | when mission has sessions | MissionsOverview.tsx:157-176
- "Active processes" subsection with pulsing accent dot per live job plus status pill and red cancel button | when topic has live jobs | MissionsOverview.tsx:178-204
- Done lane capped to 10 most recent | grouping behaviour | missionFormat.ts:51,73
- Selecting a mission swaps the whole overview for MissionDetail | on card click | MissionsOverview.tsx:378-392
- Shell can force-open one mission detail once (focusMissionId consumed once) | external delegation | MissionsOverview.tsx:282-286
- Phone-specific sizing: taller chips/buttons (`max-md:min-h-10/11`) | phone width | MissionsOverview.tsx:420,436,150,167

## missions/MissionDetail.tsx
- "Topics" back button | detail header | MissionDetail.tsx:513-515
- "Open chat" header button | when chat handlers exist | MissionDetail.tsx:516-520
- ··· "Mission actions" dropdown menu | detail header | MissionDetail.tsx:522-533
- Menu entries: "merge into…", "split selected links…", "lock/unlock title", "lock/unlock status", "close/reopen mission", "archive mission" (hidden when already archived), red "dismiss mission" | menu open; conditional states | MissionDetail.tsx:534-611
- Dismiss behind danger confirm dialog "Dismiss mission …? It is archived, never deleted." | on dismiss click | MissionDetail.tsx:603
- Red error banner | any mutation/load error | MissionDetail.tsx:617
- TopicField light grid of jobs labelled "{done} of {total} jobs finished"; clicking a light opens job or session | when jobs/sessions exist | MissionDetail.tsx:619-632
- Executive brief card: click-to-edit title (Enter saves + locks title, Escape cancels, blur saves) | brief section | MissionDetail.tsx:637-664
- Lock icons: "title locked", "status locked", or unlocked (LockOpen) indicator | brief header, conditional | MissionDetail.tsx:665,688-689
- Workspace badge pill | when mission has workspace | MissionDetail.tsx:666-675
- Status select dropdown (active/waiting/blocked/done/archived) styled with status colour | brief header | MissionDetail.tsx:676-687
- Click-to-edit goal textarea (blur saves, Escape cancels); placeholder "no goal recorded — click to add one." | brief section | MissionDetail.tsx:691-718
- Bullet lists: decisions, outcomes, open questions | only when non-empty | MissionDetail.tsx:719-721,76-88
- "next action" line in accent colour | when present | MissionDetail.tsx:722-727
- Participant chips | when present | MissionDetail.tsx:728-735
- "Chats" section listing sessions with "Open chat" rows; empty state "No chats linked yet — open a chat to start." plus inline Open chat button | chats section | MissionDetail.tsx:739-775
- Merge form (amber border): target select of non-archived other missions, merge behind danger confirm, cancel | mode=merge | MissionDetail.tsx:778-808
- Split form: "split {count} selected link(s) into a new mission", title input, split disabled until links selected + title; cancel | mode=split | MissionDetail.tsx:809-841
- Move-link form: target select + move/cancel | mode=move | MissionDetail.tsx:842-870
- "Active processes & jobs" section with "syncing jobs…" indicator while loading | jobs section | MissionDetail.tsx:873-884
- Curated timeline section; empty text "no milestones curated yet." | timeline section | MissionDetail.tsx:887-907
- Milestone rows expandable when they carry evidence refs: kind pill, clipped text with full-text tooltip, timestamp, chevron | per milestone | MissionDetail.tsx:207-233
- Evidence drilldown panel per milestone showing transcript snippet tails (last ~900 chars, prefixed …) | expanded milestone with evidence | MissionDetail.tsx:214-230,missionFormat.ts:111-114
- "select for split" toggle enabling checkbox selection mode on link rows | tasks section header | MissionDetail.tsx:913-922
- Tasks & artifacts grouped under tasks/artifacts/evidence/other headers | when links exist | MissionDetail.tsx:927-959
- Empty text "no linked tasks or artifacts yet." | no links | MissionDetail.tsx:925
- Per-link row: selection checkbox (split mode only), truncated label, kind pill, job status pill, open-artifact external-link icon (artifacts), inspect eye icon (jobs), red cancel icon (live jobs), "move" button | per link, conditional | MissionDetail.tsx:264-324
- Artifact opening: http(s) refs open in new tab, others fetched as blob into object URL in new tab | on artifact open | MissionDetail.tsx:99-112
- Inspect job opens specialist session when job has one, else falls back to legacy jobs surface | on inspect | MissionDetail.tsx:452-455
- Loading state with back button and "loading mission…" | initial load | MissionDetail.tsx:469-478
- Not-found state with red alert "mission not found: {id}" | load failure | MissionDetail.tsx:480-491
- Jobs poll every 4s while detail open | always in detail | MissionDetail.tsx:345-350

## missions/missionFormat.ts (visible behaviours)
- Timestamps rendered as locale date-time string; numeric seconds vs milliseconds auto-detected | everywhere times show | missionFormat.ts:5-15
- Text clipped with ellipsis at component-specific lengths | everywhere | missionFormat.ts:17-20
- Status pill colours: active accent, waiting amber, blocked red, done muted, archived dimmer | mission cards/selects | missionFormat.ts:76-86
