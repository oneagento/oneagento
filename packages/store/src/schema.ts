import type { Generated } from 'kysely';

/** All timestamps are integer epoch milliseconds. JSON columns hold serialised text. */
export interface UsersTable {
  id: string;
  display_name: string | null;
  created_at: number;
}

export interface IdentitiesTable {
  surface: string;
  platform_ref: string;
  user_id: string;
  created_at: number;
}

export interface ConfigOverridesTable {
  path: string;
  value: string;
  /** NULL means the key was unset on the file side when the change was made. */
  baseline: string | null;
  actor: string;
  reason: string | null;
  created_at: number;
}

export type JobStatus = 'pending' | 'leased' | 'done' | 'dead' | 'cancelled';

export interface JobsTable {
  id: string;
  kind: string;
  /** Idempotency key: at most one live job per key. */
  key: string | null;
  payload: string;
  run_at: number;
  status: JobStatus;
  lease_until: number | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface SecurityEventsTable {
  id: Generated<number>;
  ts: number;
  kind: string;
  principal_id: string | null;
  detail: string;
}

export interface SessionsTable {
  id: string;
  owner_user_id: string;
  tenant_id: string | null;
  agent: string;
  kind: string;
  parent_id: string | null;
  visibility: string;
  state: string;
  model_override: string | null;
  tool_selector: string | null;
  title: string | null;
  surface: string | null;
  /** JSON array of agent names taking part (RT-402); NULL = none. */
  participants: string | null;
  created_at: number;
  last_active_at: number;
}

export interface MessagesTable {
  id: string;
  session_id: string;
  turn_id: string | null;
  seq: number;
  role: string;
  parts: string;
  author: string | null;
  meta: string;
  created_at: number;
}

/** Previous content of a message that was patched (an async tool result arriving later). */
export interface MessageRevisionsTable {
  id: Generated<number>;
  message_id: string;
  parts: string;
  replaced_at: number;
}

/** Index of tool results by call id, so a pending result can be found and patched. */
export interface ToolResultsTable {
  session_id: string;
  call_id: string;
  message_id: string;
  status: string;
}

export interface TurnsTable {
  id: string;
  session_id: string;
  trigger: string;
  trust: string;
  status: string;
  started_at: number;
  completed_at: number | null;
  usage: string | null;
  ledger: string | null;
  error: string | null;
}

export interface InboxTable {
  id: string;
  session_id: string;
  command: string;
  idempotency_key: string | null;
  received_at: number;
  processed_at: number | null;
  /** What the command produced, as JSON, for a caller waiting on another replica (compaction). */
  outcome: string | null;
}

/** Which replica is running a session's inbox right now (multi-replica; ADR 0030 step 4). */
export interface SessionLeasesTable {
  session_id: string;
  /** The replica's id. */
  owner: string;
  expires_at: number;
  /** Set by another replica asking the owner to stop the running turn. */
  cancel_at: number | null;
}

export interface EventsTable {
  id: string;
  session_id: string;
  seq: number;
  type: string;
  turn_id: string | null;
  payload: string;
  origin: string | null;
  ts: number;
}

/** A tool call whose real result arrives later: an approval, a timer, a child agent, a background job. */
export interface PendingToolCallsTable {
  session_id: string;
  call_id: string;
  turn_id: string;
  tool: string;
  kind: string;
  ref: string;
  suspend: number;
  args: string | null;
  preview: string | null;
  principal: string;
  trust: string;
  status: string;
  created_at: number;
  expires_at: number | null;
  resolved_at: number | null;
  /** A `child` call (sub-agent job): tokens the child has spent on it so far. */
  used_input_tokens: Generated<number>;
  used_output_tokens: Generated<number>;
  /** Who provided the tool when the call was made (`builtin`, `mcp:github`). Null: a call from before this was kept. */
  source: Generated<string | null>;
  /** JSON (`PendingAccount`), when the tool acts with an account of the person who asked. */
  account: Generated<string | null>;
}

/** The account of one person at one other service (an MCP server with `auth.per: user`). */
export interface ConnectionsTable {
  service: string;
  user_id: string;
  /** Keys and what is needed to renew them, encrypted. */
  data: string;
  /** Counts the changes, so that two servers do not renew the same key at once. */
  version: number;
  renewing_until: number;
  connected_at: number;
  updated_at: number;
}

export interface ApiKeysTable {
  key_id: string;
  name: string;
  secret_hash: string;
  role: string;
  origins: string;
  trusted_user: number;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface SessionBindingsTable {
  surface: string;
  owner_user_id: string;
  key: string;
  session_id: string;
  created_at: number;
}

export interface PairingCodesTable {
  code: string;
  created_at: number;
  expires_at: number;
  consumed_at: number | null;
  grant_admin: number;
  user_id: string | null;
  created_by: string | null;
}

export interface DevicesTable {
  device_id: string;
  device_name: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  paired_from_code: string | null;
  is_admin: number;
  user_id: string | null;
}

/** Credentials this instance holds for other services, encrypted (see CredentialStore). */
/** Context windows learned from overflows or discovered from providers (spec 05 §4.12). */
export interface HeartbeatNotesTable {
  id: string;
  content: string;
  source: string;
  author_user_id: string;
  author_id: string;
  trust: string;
  created_at: number;
  read_at: number | null;
  cycle_id: string | null;
}

export interface HeartbeatStateTable {
  id: number;
  state_md: string;
  state_updated_at: number | null;
  last_fired_at: number | null;
  last_status: string | null;
  last_error: string | null;
  cycles: number;
}

export interface NotificationsTable {
  id: string;
  user_id: string;
  source: string;
  level: string;
  text: string;
  handover: string;
  status: string;
  origin_session_id: string | null;
  session_id: string | null;
  actioned_by: string | null;
  created_at: number;
  actioned_at: number | null;
}

/** Things that work once and soon end: a sign-in in progress, the code a page swaps for its tokens. */
export interface OneTimeTable {
  /** A hash of kind and secret; the secret itself is only with whoever has to bring it back. */
  id: string;
  kind: string;
  /** Encrypted. */
  data: string;
  expires_at: number;
}

/** One sign-in of a person through a login provider, kept so that it can be ended. */
export interface SignInsTable {
  id: string;
  user_id: string;
  provider: string;
  /** What the provider said about them, as JSON. */
  person: string;
  /** Counts the renewals: only the renewal token of the current number is good. */
  renewal: number;
  created_at: number;
  renewed_at: number;
  expires_at: number;
  ended_at: number | null;
}

export interface PushSubscriptionsTable {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  vapid_key: string;
  principal_id: string | null;
  created_at: number;
}

export interface NotificationDeliveriesTable {
  notification_id: string;
  sink: string;
  status: string;
  attempts: number;
  error: string | null;
  updated_at: number;
}

export interface SchedulesTable {
  id: string;
  owner_user_id: string;
  session_id: string | null;
  agent: string | null;
  description: string;
  notes: string;
  rule: string;
  timezone: string;
  first_fire_at: number;
  next_fire_at: number | null;
  status: string;
  target: string;
  target_name: string | null;
  catch_up: string;
  run_as: string;
  created_by: string;
  config_id: string | null;
  last_fired_at: number | null;
  last_done_at: number | null;
  fire_count: number;
  created_at: number;
  updated_at: number;
}

export interface KbFilesTable {
  base: string;
  path: string;
  /** The name citations show; null for rows from before migration 0015. */
  label: string | null;
  sha: string;
  chunks: number;
  synced_at: number;
}

export interface ContextStateTable {
  session_id: string;
  summary_message_id: string | null;
  kept_from_seq: number;
  cleared_before_seq: number;
  summary: string;
  compactions: number;
  updated_at: number;
}

export interface ModelLimitsTable {
  key: string;
  kind: string;
  entry_id: string;
  max_input_tokens: number;
  max_output_tokens: number | null;
  limit_includes_output: number | null;
  detail: string;
  observed_at: number;
}

export interface CredentialsTable {
  kind: string;
  name: string;
  data: string;
  updated_at: number;
}

export interface MediaTable {
  id: string;
  session_id: string | null;
  owner_user_id: string;
  turn_id: string | null;
  kind: string;
  mime: string;
  filename: string;
  size: number;
  sha256: string;
  blob_key: string;
  direction: string;
  created_at: number;
  /** Speech-to-text of an audio file, once made. */
  transcript?: string | null;
}

export interface A2aTasksTable {
  tenant: string;
  owner: string;
  id: string;
  context_id: string;
  status_last_updated: number;
  status_state: string | null;
  status: string | null;
  artifacts: string | null;
  history: string | null;
  metadata: string | null;
  protocol_version: string | null;
}

/** Agents allowed to call this one (we are their OAuth authorization server). */
export interface A2aClientsTable {
  client_id: string;
  client_secret_hash: string;
  name: string;
  agent_card_url: string | null;
  agent_pubkey: string | null;
  status: string;
  created_at: number;
  approved_at: number | null;
  last_token_at: number | null;
}

/** Our credentials for calling other agents (we are their OAuth client). */
export interface A2aCredentialsTable {
  target_url: string;
  client_id: string;
  client_secret: string;
  status: string;
  created_at: number;
}

/** ADR 0019: agents we have connected with, and where to find them again. */
export interface P2pContactsTable {
  peer_id: string;
  peer_url: string;
  /** The peer's Ed25519 key, once a signed handshake proved it. */
  pubkey: string | null;
  /** 1 once a connection was end-to-end encrypted: plaintext claiming to be this peer is refused. */
  e2e: number;
  session_id: string | null;
  created_at: number;
  last_connected_at: number;
}

/** ADR 0019: handshakes in progress (inbound waiting for the operator, outbound waiting for the peer). */
export interface P2pPendingTable {
  request_id: string;
  role: string;
  peer_id: string;
  peer_url: string;
  client_secret: string;
  server_secret: string | null;
  pubkey: string | null;
  /** The peer's E2E offer (inbound: its signed ephemeral key), as JSON. */
  e2e: string | null;
  status: string;
  /** The address the request came from, for the per-address limit. */
  address: string | null;
  created_at: number;
  expires_at: number;
}

/** ADR 0019: what waits for the operator from a P2P conversation (a reply over the auto-reply limit, a peer's task request). */
export interface P2pHeldTable {
  held_id: string;
  peer_id: string;
  session_id: string | null;
  kind: string;
  /** The whole reply (D21), or the task request's tool name. */
  text: string;
  /** A task request's arguments, as JSON. */
  args: string | null;
  created_at: number;
}

/** The last state of a polled inbound source, so changes made while stopped are reported. */
export interface InboundStateTable {
  source: string;
  /** What the source watches (type and settings); a different one starts afresh. */
  fingerprint: string;
  state: string;
  updated_at: number;
}

/**
 * Tokens used per user and UTC day. Written with each turn's completion and never
 * cascaded from a conversation, so deleting a conversation does not give its tokens back.
 */
export interface UsageDailyTable {
  user_id: string;
  /** Start of the UTC day, epoch milliseconds. */
  day: number;
  input_tokens: number;
  output_tokens: number;
  turns: number;
}

export interface Database {
  usage_daily: UsageDailyTable;
  inbound_state: InboundStateTable;
  schedules: SchedulesTable;
  heartbeat_notes: HeartbeatNotesTable;
  heartbeat_state: HeartbeatStateTable;
  notifications: NotificationsTable;
  notification_deliveries: NotificationDeliveriesTable;
  push_subscriptions: PushSubscriptionsTable;
  one_time: OneTimeTable;
  sign_ins: SignInsTable;
  connections: ConnectionsTable;
  kb_files: KbFilesTable;
  context_state: ContextStateTable;
  model_limits: ModelLimitsTable;
  credentials: CredentialsTable;
  media: MediaTable;
  pairing_codes: PairingCodesTable;
  devices: DevicesTable;
  session_bindings: SessionBindingsTable;
  api_keys: ApiKeysTable;
  a2a_tasks: A2aTasksTable;
  a2a_clients: A2aClientsTable;
  a2a_credentials: A2aCredentialsTable;
  p2p_contacts: P2pContactsTable;
  p2p_pending: P2pPendingTable;
  p2p_held: P2pHeldTable;
  pending_tool_calls: PendingToolCallsTable;
  sessions: SessionsTable;
  messages: MessagesTable;
  message_revisions: MessageRevisionsTable;
  tool_results: ToolResultsTable;
  turns: TurnsTable;
  inbox: InboxTable;
  session_leases: SessionLeasesTable;
  events: EventsTable;
  users: UsersTable;
  identities: IdentitiesTable;
  config_overrides: ConfigOverridesTable;
  jobs: JobsTable;
  security_events: SecurityEventsTable;
}
