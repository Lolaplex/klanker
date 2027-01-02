export type InstanceKind = "local" | "remote";

export interface InstanceEndpoint {
  base_url: string;
  secret?: string;
}

export interface InstanceTailscale {
  node: string;
  fqdn?: string;
}

/** Host provider manifest row as served by GET /v1/providers. */
export interface AgentCommand {
  name: string;
  description: string;
  hint: string;
}

export interface ProviderRow {
  name: string;
  /** Optional display label authored in the manifest. */
  label?: string;
  kind?: string;
  model?: string;
  when?: string;
  models?: string[];
  /** Probe-reported current/default agent mode beside the `modes` list
   *  (ACP capability cache) — display-only fallback, never a wire default. */
  mode?: string;
  modes?: string[];
  thought_level?: string;
  thought_levels?: string[];
  speed?: string;
  speeds?: string[];
  /** Slash commands an external agent offers in its session. */
  commands?: AgentCommand[];
  /** "file" = manifest under <host>/providers (deletable); "env" = managed by the host. */
  source?: string;
  configurable?: boolean;
  /** ACP agent command on file-managed acp-agent manifests. */
  command?: string;
  url?: string;
  url_env?: string;
  key_env?: string;
  /** ACP agent: auth methods advertised at initialize + probe auth flag. */
  auth_methods?: string[];
  auth_required?: boolean;
  /** Server-side secret vault holds the row's key_env (U01 contract —
   *  never the secret itself, just the configured flag). */
  key_configured?: boolean;
  /** OpenAI-compatible model discovery metadata (agents-relay W25b). All
   *  optional so rows from older relays keep their previous meaning. */
  auto_discover?: boolean;
  key_required?: boolean;
  /** Secret presence only — never secret material. */
  key_present?: boolean;
  /** Last successful model-discovery cache timestamp (unix seconds on new relays). */
  models_ts?: number;
  /** Last discovery failure, sanitized server-side; last good models may still be present. */
  models_error?: string;
  /** Human-readable model titles keyed by exact wire id (agents-relay
   *  discovery cache v2 — OpenRouter-style endpoints advertise a `name`
   *  beside the id). Absent on older relays and for nameless sources. */
  model_names?: Record<string, string>;
  /** File overlay shadows a packaged provider of the same name, when the relay exposes it. */
  shadows_builtin?: boolean;
  /** Probe/config error reported by the relay (e.g. missing agent command). */
  error?: string;
}

/** Execution options stored beside one provider/model selection. Values are
 *  normalized server-side; absent keys mean provider defaults, not a hidden
 *  local cache. */
export interface ExecutionOptions {
  reasoning?: string;
  acp_mode?: string;
  thought_level?: string;
  speed?: string;
}

/** Flat {provider, model} tuple plus its execution-option state — the pick
 *  unit for chat overrides and favorites. */
export interface ModelPick {
  provider: string;
  model: string;
  options?: ExecutionOptions;
}

/** `/v1/model` resolution result. `scope` provenance is additive server data;
 *  older relays omit user/options and legacy scope values. */
export interface ResolvedModelPick extends ModelPick {
  scope: "session_user" | "session" | "user" | "workspace" | "env" | string;
  user?: string;
  ts?: number;
}

export interface DesktopSettings {
  /** Fallback workdir boundary for local instances without their own. */
  workspace: string;
  /** Launch the desktop app on OS login (tauri-plugin-autostart). */
  autostart: boolean;
  /** Bind the managed serve on 0.0.0.0 (LAN hub) instead of 127.0.0.1. */
  hub_mode: boolean;
}

export interface KlankerInstance {
  id: string;
  name: string;
  slug: string;
  role: string;
  provider: string;
  model: string;
  base_url?: string;
  workspace: string;
  lock_workspace: boolean;
  port: number;
  system_prompt: string;
  sensors?: Record<string, boolean>;
  kind: InstanceKind;
  /** "relay" = mounted through the serving relay's /v1/remote/<id> proxy —
   *  the remote secret lives server-side, never in the client.
   *  "channel" = hub-paired device row (dev-<device_id>) proxied over the
   *  live hub channel — removal revokes the device, not a remotes row. */
  via?: "relay" | "channel";
  /** Paired device id on via="channel" rows (remote id is `dev-<id>`). */
  device_id?: string;
  endpoint?: InstanceEndpoint;
  tailscale?: InstanceTailscale;
  created_at: string;
  updated_at: string;
  session?: string;
  user_id?: string;
  persona?: string;
  secret?: string;
  has_secret?: boolean;
}

export interface ProcessStatus {
  is_running: boolean;
  pid?: number;
  port: number;
  state: "running" | "stopped" | "port_busy" | "not_owned" | "starting" | "warming" | "lost" | "not_found" | "incompatible";
  detail?: string;
  /** Desktop serve ownership: true = spawned/managed by this app, false =
   * adopted or foreign. Absent on plain relay health probes. */
  owned?: boolean;
}

/** desktop_bootstrap: managed local relay + its bearer secret (memory only). */
export interface DesktopBootstrap {
  instance: KlankerInstance;
  base_url: string;
  secret: string;
  status: ProcessStatus;
}

/** User-plane identity summary exposed by `/v1/klanker/user` — metadata only,
 *  never secret material or raw store contents. */
export interface UserPlaneProfile {
  id: string;
  did?: string;
  display_name?: string;
  sync_policy?: "local" | "synced" | string;
  sync_hosts?: string[];
  policy_error?: boolean;
}

export interface UserMemoryFile {
  path: string;
  bytes: number;
}

/** Bounded collaboration profile card stored on a workspace member row. */
export interface MemberProfileCard {
  display_name?: string;
  language?: string;
  tone?: "normal" | "concise" | "terse" | string;
  style_note?: string;
}

export interface WorkspaceMemberProfile {
  id: string;
  role?: string;
  did?: string;
  profile?: MemberProfileCard;
}

/** Observed chat actor attribution. `id` is the provider-stable subject; the
 *  other fields are presentation claims and must never be conflated with it. */
export interface ChatActor {
  kind?: string;
  id: string;
  displayName?: string;
  serverNick?: string;
  username?: string;
}

/** Feedback-only reaction summary folded onto its target message. */
export interface ChatMessageReaction {
  emoji: string;
  count?: number;
  actors?: string[];
}

/** Public artifact reference emitted by the relay on tool_end/artifact/
 *  artifacts/trailer SSE frames and session message events (klanker#219).
 *  `url` is a relay route (`/v1/workspaces/<ws>/artifacts/<id>`), never a
 *  local filesystem path — the web shell must refuse anything else. */
export interface ArtifactRef {
  id: string;
  name: string;
  mime?: string;
  kind?: "image" | "video" | "audio" | "pdf" | "file" | string;
  size?: number;
  sha256?: string;
  module?: string;
  tool?: string;
  session?: string;
  run?: string;
  created_at?: string;
  url: string;
}

/** Latest LoopGovernor checkpoint projected onto the active assistant turn. */
export interface CheckpointTelemetry {
  round: number;
  quantum: number;
  stall_score: number;
  progress_rounds: number;
  status: string;
}

/** Team manifest carried by a persona row with role "team". */
export interface TeamManifest {
  members: string[];
  lead: string;
  limit?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "klanker" | "system" | "tool";
  content: string;
  timestamp: string;
  elapsed_ms?: number;
  /** Names of files sent with this message; those the workspace keeps are in `artifacts`. */
  attachments?: string[];
  /** Reasoning stream captured for this completed assistant turn. */
  thinking?: string;
  /** Non-destructive stream failure shown below preserved partial content. */
  streamError?: string;
  /** Live assistant bubble not yet finished. */
  streaming?: boolean;
  /** Optimistic row not yet accepted by the server. */
  pending?: boolean;
  /** Token usage of this assistant turn (input/output split from the wire). */
  tokens_in?: number;
  tokens_out?: number;
  /** Estimated USD cost of this assistant turn. */
  cost_usd?: number;
  /** Model id that produced this assistant turn (usage wire frames). */
  model?: string;
  /** Client-side turn failure annotation — never a model answer. */
  error?: boolean;
  /** The send was refused because the computer that owns the chat is off. */
  ownerOffline?: boolean;
  /** The turn ended without a full answer; this row holds what arrived. */
  interrupted?: "stopped" | "failed" | "restart" | "limit";
  /** Why the turn failed, in the server's words. */
  reason?: string;
  /** Relay-emitted execution tier for this assistant turn. */
  tier?: string;
  /** Requested/resolved turn mode accompanying the tier frame. */
  turn_mode?: string;
  /** First-party trace event id, when the relay exposes one. */
  eventId?: string;
  /** Canonical conversation key for multi-user rooms/threads. */
  conversation?: string;
  /** Sender attribution for multi-author rooms. */
  actor?: ChatActor;
  /** Team member persona id that spoke this assistant message. */
  persona?: string;
  /** Quiet team-engine handoff line, without the wire prefix. */
  teamLine?: string;
  /** Folded feedback reactions; never interactive or authoritative. */
  reactions?: ChatMessageReaction[];
  /** Files of this message (sent by the person or made in the answer), deduped by id. */
  artifacts?: ArtifactRef[];
  /** Latest loop-governor checkpoint for this active assistant turn. */
  checkpoint?: CheckpointTelemetry;
  /** Count of mid-turn context compactions observed for this assistant turn. */
  compaction_count?: number;
  /** Compact orchestrator routing receipt shown in the command stream while
   *  the user turn itself continues inside the linked topic session. */
  routeCard?: {
    action: "attach" | "create";
    mission_id: string;
    mission_title: string;
    session_id: string;
    status?: "running" | "done" | "error";
    workspace?: string;
    workspace_label?: string;
    /** Who talks there, when it is a team. */
    members?: string[];
  };
  /** What a chat ordered here came to. */
  resultCard?: {
    session_id: string;
    title: string;
    status: "done" | "failed";
    text: string;
    workspace?: string;
    workspace_label?: string;
    members?: string[];
  };
  /** Finished jobs reporting back; the lead's turn follows this line. */
  jobResults?: { task_id: string; specialist: string; status: string; title: string; text: string }[];
}

export interface TurnResponse {
  reply: string;
  session: string;
  user_id: string;
  elapsed_ms: number;
}

export interface TracePage {
  lines: string[];
  note: string;
}

export interface DiscoveredPeer {
  hostname: string;
  ip: string;
  fqdn?: string;
  endpoint: string;
  /** From GET /health — hub-connect suggestion inputs (host_id + url). */
  host_id?: string;
  version?: string;
}

/** Rich approval preview contract (U02 — agents-relay sanitize_preview). */
export type ApprovalPreview =
  | {
      kind: "command";
      argv: string[];
      cwd?: string;
      risk?: "low" | "medium" | "high";
    }
  | {
      kind: "diff";
      path: string;
      old_text?: string;
      new_text?: string;
      unified?: string;
      truncated?: boolean;
      binary?: boolean;
      error?: string;
    };

export interface PendingApproval {
  id: string;
  tool: string;
  summary: string;
  /** Rich review payload served by U02-capable relays; absent on older
   *  spokes — the banner falls back to summary || tool. */
  preview?: ApprovalPreview;
  /** Owning workspace when the relay serves it (remote asks mirror into
   *  the same /v1/approvals feed — klanker#148/#152). */
  workspace?: string;
  /** Session the ask belongs to + the device expected to decide (wire
   *  fields; absent on older relays). */
  session?: string;
  device?: string;
}

/** execution object of a workspace row (agents-relay#43, klanker#176). */
export interface WorkspaceExecution {
  owner?: string;
  failover?: "standby" | "none" | string;
  lease_sec?: number;
  [key: string]: unknown;
}

export interface WorkspaceRow {
  id: string;
  label?: string;
  origin_host_id?: string;
  origin_host_label?: string;
  workdir?: string;
  workdir_lock?: boolean;
  browser_profile?: string;
  approval_mode?: "off" | "ask" | "strict" | string;
  // Ownership/share policy (agents-relay#43) — present on relays that
  // serve the full workspace row; absent on older ones (missing reads local).
  sync_policy?: string;
  sync_hosts?: string[];
  default_host?: string;
  default_persona?: string;
  repos?: WsRepoPatch[];
  execution?: WorkspaceExecution;
  // klanker#175: host-local attached folders (operator-only — they never
  // land in synced state) + sandbox isolation surface.
  folders?: string[];
  isolation?: string;
  effective_isolation?: string;
  effective_workdir_lock?: boolean;
  is_home?: boolean;
  /** True only when other users share this workspace. Own multi-device
   *  replication is personal sync and must stay visually quiet. */
  shared_externally?: boolean;
  shared_member_count?: number;
  sync_state?: "bootstrapping" | "syncing" | "synced" | "offline" | "local" | "error" | string;
}

export interface ArchivedWorkspaceRow {
  archive_id: string;
  id: string;
  label: string;
  origin_host_id?: string;
  origin_host_label?: string;
  archived_at: string;
}

export interface ArchivedPersonaRow {
  archive_id: string;
  id: string;
  name: string;
  role?: string;
  archived_at: string;
}

export interface ArchivedSessionRow {
  id: string;
  persona: string;
  title: string;
  archived_at: string;
  last_active?: string;
}

export interface ArchivedSpecialistRow {
  archive_id: string;
  id: string;
  name: string;
  role?: string;
  scope: "personal";
  archived_at: string;
}

/** repos[] wire row: {slug, url, checkout_mode} — `path` is refused
 *  server-side (host-local checkouts live in host_paths.json). */
export interface WsRepoPatch {
  slug: string;
  url?: string;
  checkout_mode?: "worktree" | "shared" | string;
}

/** Conversation lane kind for the Continuum sidebar model. Older relays omit
 *  it; the client then treats the oldest durable thread as the continuum. */
export type SessionKind = "continuum" | "mission";

/** Session summary row (`GET .../personas/<id>/sessions` → sessions[]).
 *  `origin_channel` is the relay-stamped unified-history origin
 *  ("web" | "telegram" | "discord" | "acp" | "cron" | "cli" | any string);
 *  `channel` is the legacy wire field older relays carry instead. */
export interface SessionListRow {
  id: string;
  goal?: string;
  title?: string;
  host?: string;
  created_at?: string;
  last_active?: string;
  branch?: string;
  repo?: string;
  wip_unpushed?: boolean;
  last_message?: string;
  last_role?: "user" | "assistant";
  origin_channel?: string;
  channel?: string;
  kind?: SessionKind | string;
  ephemeral?: boolean;
  mission?: boolean;
  parent_session?: string;
  /** Team persona id when this ordinary chat runs as a team. */
  team?: string;
}

/** Relay session/trace event (`GET .../sessions/<id>` → events[]).
 *  `metadata` fields vary by `type` — readers narrow what they need. */
export interface SessionEvent {
  type?: string;
  ts?: string;
  metadata?: { role?: string; content?: unknown } & Record<string, unknown>;
  [key: string]: unknown;
}

export interface JobRow {
  id: string;
  goal?: string;
  status?: string;
  result?: string;
  created_at?: string;
}

export interface ScheduleRunRow {
  entity?: string;
  name?: string;
  status?: string;
  minute?: string;
  fired_at?: string;
  fired_by?: string;
  one_shot?: string | boolean;
  reply_summary?: string;
}

/** One thing that runs by itself: a reminder, a routine or a watch. */
export interface PlannedRow {
  name: string;
  type: "reminder" | "routine" | "watch";
  text: string;
  scope: "user" | "workspace";
  workspace: string;
  workspace_label: string;
  at: string;
  cron: string;
  timezone: string;
  watch: string;
  paused: boolean;
  next_run: string;
  runs_on: string;
  last_run: ScheduleRunRow | null;
}

export interface RelayEvent {
  id: number;
  kind: string;
  workspace: string;
  ts: number;
  payload: Record<string, unknown>;
}

export type NotificationType =
  | "approval"
  | "reminder"
  | "routine"
  | "alert"
  | "failure"
  | "webhook"
  | "handoff"
  | "bg_job"
  | "system"
  | "turn"
  | "meeting.detected";

export type NotificationChannel = "in_app" | "web_push" | "desktop" | "telegram" | "discord";

export interface NotificationItem {
  id: string;
  ts: number;
  created_at: string;
  type: NotificationType;
  severity: string;
  title: string;
  body: string;
  url: string;
  workspace: string;
  scope?: "user" | "workspace";
  persona?: string;
  session?: string;
  source?: string;
  ref_id?: string;
  dedupe_key?: string;
  read: boolean;
  read_at?: string;
  dismissed?: boolean;
  resolved_at?: string;
}

export interface NotificationChannelStatusEntry {
  configured: boolean;
  token_configured?: boolean;
  token_source?: string;
  target?: string;
  target_saved?: string;
  default_targets?: string[];
  polling_active?: boolean;
  restart_required?: boolean;
  subscriptions?: number;
  reason?: string;
}

export interface NotificationHostMeta {
  id: string;
  label: string;
}

export interface NotificationSettingsBundle {
  prefs: NotificationPrefs;
  channel_status?: Partial<Record<NotificationChannel, NotificationChannelStatusEntry>>;
  host?: NotificationHostMeta;
}

export interface NotificationPrefs {
  channels: Record<NotificationChannel, boolean>;
  types: Record<string, Record<NotificationChannel, boolean>>;
  targets: { telegram: string; discord: string };
  quiet_hours: {
    enabled: boolean;
    start: string;
    end: string;
    timezone: string;
    allow_urgent: boolean;
  };
}

export interface PairCreateResult {
  mode: "web" | "remote";
  code: string;
  token: string;
  pair_url: string;
  expires_in: number;
  expires_at: number;
  host_id: string;
  /** Relay-advertised reachable base plus loopback substitution metadata
   *  (agents-relay#139); absent on older relays. */
  advertised_url?: string;
  loopback_substituted?: boolean;
  loopback_warning?: boolean;
}

export interface StoreItem {
  id: string;
  kinds: string[];
  attrs: Record<string, unknown>;
  actor?: string | null;
  ts?: string | null;
}

export interface StoreListResult {
  supported: boolean;
  items: StoreItem[];
}

export interface StorePaneResult {
  entity: string;
  target: string;
  content: string;
  mime: string;
}

export interface RelayCapabilities {
  store: boolean;
  voice: boolean;
  caldav: boolean;
  /** null = relay too old to report speech-to-text configuration. */
  sttConfigured: boolean | null;
  sttReason: string | null;
  sttProvider?: string | null;
  sttStreaming?: boolean | null;
}

// --- hub links / paired devices ------------------------------------------

/** Owner-link trust state for one hub link. `legacy` means the row predates
 *  the redeem-time credential-kind marker: the device may be an owner-fleet
 *  peer or a ws-member guest credential, and clients must never infer which. */
export type OwnerLinkState = "owner" | "ws_member" | "legacy";

/** GET /v1/hub/links row: a live paired-hub link on THIS relay (spoke side). */
export interface HubLink {
  hub_id: string;
  hub_url: string;
  device_id: string;
  label: string;
  connected_at: number;
  connected: boolean;
  /** True/false once the credential kind is known; null when legacy. Absent
   *  on older relays that do not expose klanker#283 yet. */
  owner_link?: boolean | null;
  owner_link_state?: OwnerLinkState;
  needs_owner_link_assertion?: boolean;
  revoked?: boolean;
  last_error?: string;
}

/** Operator nudge for legacy unmarked owner links. The hub ids are candidates
 *  for the explicit `klanker hub mark-owner` assertion only — never for an
 *  automatic owner interpretation. */
export interface OwnerLinkNudge {
  needed: boolean;
  count: number;
  hubs: string[];
  command?: string;
}

/** Normalized `/v1/hub/links` payload. The nudge fields are optional because
 *  older relays return only the legacy flat link rows. */
export interface HubLinksState {
  links: HubLink[];
  legacy_owner_links?: string[];
  owner_link_nudge?: OwnerLinkNudge;
}

/** Operator-authored user-plane sync policy patch. The editor refuses an
 *  enabled empty host list; non-host/unknown device ids are refused by the
 *  relay fail-closed. */
export interface UserSyncPatch {
  sync_policy: "local" | "synced";
  sync_hosts: string[];
}

/** POST /v1/hub/connect result (200); failures throw with the relay error. */
export interface HostInfo {
  host_id: string;
  host_label: string;
  /** Wave 21A (klanker#169): relay-side docker daemon reachability.
   *  Optional — older relays omit it; treat undefined as "unknown". */
  docker_ready?: boolean;
  /** "container" when shared workspaces default to container isolation. */
  default_shared_isolation?: string;
}

export interface HubConnectResult {
  ok: boolean;
  hub_id?: string;
  device_id?: string;
  connected?: boolean;
  /** True when the hub was already linked — the grant refreshed in place. */
  reused?: boolean;
  /** True when the connecting server automatically took over as hub. */
  role_flipped?: boolean;
  hub_host_id?: string;
  hub_elected?: string;
  error?: string;
}

/** GET /v1/hub/devices row: a device paired with THIS relay (hub side). */
export interface HubDevice {
  id: string;
  label: string;
  host_id: string;
  role: string;
  created_at: number;
  last_seen: number;
  has_token: boolean;
  connected: boolean;
  /** ws_member allowlist / shared ws ids — optional, newer relays only. */
  allowlist?: string[];
  workspaces?: string[];
}

/** GET /v1/hub/leases row: active (ws, session) execution lease. */
export interface HubLease {
  ws: string;
  session: string;
  holder: string;
  run_id: string;
  fence: number;
  expires_in: number;
}

/** Ownership/share keys of PATCH /v1/workspaces/<id> (admin-only). */
export interface WorkspacePolicyPatch {
  sync_policy?: "local" | "synced" | "shared" | string;
  sync_hosts?: string[];
  default_host?: string | null;
  repos?: WsRepoPatch[];
  execution?: WorkspaceExecution;
  /** Host-local attached folders + sandbox isolation (klanker#175/#176). */
  folders?: string[];
  isolation?: "local" | "container" | "" | string;
}

/** GET /v1/workspaces/<ws>/inbox — team feed: per-persona handoff counts
 *  plus the recent handoff/reply events (agents-relay wake.team_inbox). */
export interface WsInbox {
  personas: Record<string, WsInboxPersona>;
  recent: { at?: string; task?: string; title?: string; status?: string; from?: string; to?: string }[];
}

export interface WsInboxPersona {
  open?: number;
  running?: number;
  done?: number;
  failed?: number;
  unread?: number;
  total?: number;
}

export interface SharePerson {
  uid: string;
  name: string;
  state: "invited" | "active" | "left" | string;
  last_at: string;
  error: string;
}

export interface WorkspaceShareOverview {
  ok?: boolean;
  me: { uid: string; name: string };
  people: SharePerson[];
  shares: {
    memory: string[];
    tasks: number;
    repos: string[];
  };
  repos_from_people: { name?: string; url?: string }[];
}

export interface ShareInviteResult {
  ok?: boolean;
  code: string;
}

export interface ShareJoinResult {
  ok?: boolean;
  workspace?: string;
}

/** GET /v1/workspaces/<ws>/personas/<p>/inbox task row. */
export interface InboxTask {
  id: string;
  title?: string;
  note?: string;
  status?: string;
  owner?: string;
  reply_summary?: string;
  created_at?: string;
  updated_at?: string;
  wake?: boolean;
}

export interface WorkspaceAdoptResult {
  ok?: boolean;
  workspace?: string;
  adopted?: boolean;
  error?: string;
}

/** GET /v1/workspaces/<ws>/hosts payload. */
export interface WorkspaceHosts {
  workspace: string;
  sync_policy: string;
  owner: string;
  default_host: string;
  hub_offline: boolean;
  self_device_id?: string;
  hosts: WorkspaceHost[];
  /** Spoke-side (klanker#183/W15-01): /v1/hub/peers was refused or
   *  unreachable while the hub link itself is live — the rows below are
   *  the synthesized self+hub subset, not the real peer list. Distinct
   *  from hub_offline (the hub link itself is down). */
  peers_degraded?: boolean;
  /** Rows were synthesized locally (self+hub) instead of relayed. */
  peers_synthesized?: boolean;
  /** Durable hub announce collisions awaiting explicit adoption on this spoke. */
  pending_collisions?: Array<{ hub: string; [key: string]: unknown }>;
  /** Spoke-side: hub explicitly returned 403 for this workspace (e.g. ID collision). */
  sync_rejected?: boolean;
  sync_error?: string;
  /** True only when members outside the authenticated owner's user plane
   *  share the workspace. Own replicas never set this bit. */
  shared_externally?: boolean;
  shared_member_count?: number;
  sync_state?: "bootstrapping" | "syncing" | "synced" | "offline" | "local" | "error" | string;
}

export interface WorkspaceHost {
  /** Canonical execution wire id. Switch calls use this spelling only. */
  device_id: string;
  /** Canonical machine identity when the relay serves fleet metadata. */
  host_id?: string;
  /** Scoped historical binding spellings that resolve to this machine. */
  aliases?: string[];
  /** Authenticated-user metadata some relays expose for account surfaces.
   *  It is never an execution-target grouping key. */
  uid?: string;
  label: string;
  role: string;
  self: boolean;
  online: boolean;
  via: string;
  last_seen: number;
  status: string;
  leases: WorkspaceHostLease[];
  /** Ghost member per the canonical machine directory: revoked/dismissed, or
   *  unknown to it. Still a configured member, never an execution target. */
  stale?: "revoked" | "orphaned";
}

export interface WorkspaceHostLease {
  session: string;
  run_id: string;
  fence: number;
  expires_in: number;
}

/** POST /v1/workspaces/<ws>/sessions/<sid>/host payload — returned parsed
 *  (never thrown) so 409 lease conflicts surface `holder` to the caller.
 *  Error bodies carry `failover` ("standby"|"none") + `bound_host`; the
 *  success `checkpoint` carries `unpushed`. */
export interface SessionHostSwitch {
  ok?: boolean;
  session?: string;
  host?: string;
  unchanged?: boolean;
  checkpoint?: { unpushed?: boolean } & Record<string, unknown>;
  holder?: string;
  bound_host?: string;
  failover?: string;
  error?: string;
  status?: number;
}

export type SyncPhase = "bootstrapping" | "syncing" | "synced" | "offline" | "local" | "error" | string;

export interface SyncAffectedDevice {
  device_id: string;
  label?: string;
  role?: string;
  online?: boolean;
  state?: string;
  pending_ops?: number;
  error?: string;
  last_ok_at?: number;
}

export interface SyncPlaneStatus {
  state: string;
  pending_ops?: number;
  last_synced_at?: number;
  error?: string;
  transfer_done?: number;
  transfer_total?: number;
  reason_code?: string;
  last_ok_at?: number;
  affected_devices?: SyncAffectedDevice[];
  retryable?: boolean;
  sync_rejected?: boolean;
}

/** GET /v1/sync/status — fleet-wide calm-sync projection. */
export interface SyncStatus {
  ok: boolean;
  phase: SyncPhase;
  hub_connected: boolean;
  synced_count: number;
  total_count: number;
  ops_done?: number;
  ops_total?: number;
  ops_pending?: number;
  transferring?: boolean;
  user_plane?: SyncPlaneStatus;
  workspaces?: Record<string, SyncPlaneStatus>;
}

/** Canonical authenticated-owner machine row served by GET /v1/devices. */
export interface OwnerDeviceRow {
  device_id: string;
  host_id?: string;
  label?: string;
  display_name?: string;
  role?: "hub" | "host" | "client" | string;
  is_hub?: boolean;
  host_kind?: "server" | "desktop" | string;
  is_server?: boolean;
  advertised_url?: string;
  is_self?: boolean;
  online?: boolean;
  os?: string;
  credential_ids?: string[];
  status?: "active" | "revoked" | string;
  sync_mode?: "full" | "metadata-only" | string;
  excluded_workspaces?: string[];
  platform?: string;
  uid?: string;
  last_seen?: string | number;
  created_at?: string | number;
  paired_at?: string | number;
  revoked_at?: string | number;
}

export interface OwnerDeviceWorkspaceRef {
  id: string;
  label?: string;
}

export interface OwnerDeviceFleet {
  uid: string;
  devices: OwnerDeviceRow[];
  workspaces?: OwnerDeviceWorkspaceRef[];
}

/** Signed inter-persona A2A endpoint (`agents-wire` canonical endpoint). */
export interface A2AEndpoint {
  did?: string | null;
  host_id?: string | null;
  ws_id?: string;
  persona?: string;
}

export type A2AClaimState = "pending" | "claimed" | "running" | "done" | "failed" | "dead_letter" | string;

/** Payload/body fields projected from one immutable signed A2A envelope. */
export interface A2AMessage {
  message_id: string;
  conversation_id: string;
  root_task_id?: string;
  parent_message_id?: string | null;
  kind?: string;
  from?: A2AEndpoint;
  to?: A2AEndpoint;
  lineage?: string[];
  hop_count?: number;
  max_hops?: number;
  budget?: Record<string, unknown>;
  payload?: {
    subject?: string;
    text?: string;
    parts?: unknown[];
    metadata?: Record<string, unknown>;
  };
  issued_at?: number;
  expires_at?: number;
  claim_state?: A2AClaimState;
  error?: string;
  attempts?: number;
}

/** Derived signed-A2A conversation row returned by the workspace operator API. */
export interface A2AThread {
  conversation_id: string;
  root_task_id?: string;
  messages: A2AMessage[];
  status: A2AClaimState;
  error?: string;
  attempts?: number;
  paused?: boolean;
  workspace_paused?: boolean;
  dead_letter_count?: number;
  hop_count?: number;
  max_hops?: number;
  from_persona?: string;
  to_persona?: string;
  subject?: string;
  updated_at?: number;
  legacy?: boolean;
}

export interface A2AThreadsResult {
  ok: boolean;
  workspace: string;
  paused: boolean;
  /** False when this host does not let agents answer on their own. */
  answers: boolean;
  threads: A2AThread[];
}

export interface A2AMutationResult {
  ok: boolean;
  message_id?: string;
  conversation_id?: string;
  retry_of?: string;
  created?: boolean;
}

export interface A2APauseResult {
  ok: boolean;
  workspace: string;
  paused: boolean;
  conversation_id?: string;
}
