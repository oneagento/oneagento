export type EventType =
  | "tool_call" | "tool_result" | "token" | "done" | "error" | "retry"
  | "session_ready" | "session_not_found" | "session_state" | "presence" | "message_saved"
  | "thinking" | "status" | "approval_requested" | "model_switched"
  | "tool_enabled" | "tool_disabled" | "tools_added" | "tools_removed" | "tools_exposed" | "tool_selector_changed"
  | "subagent_started" | "subagent_finished"
  | "tool_oauth_error" | "tool_oauth_authorize_url";

export type SessionState = "idle" | "running" | "awaiting_approval" | "closed";

export interface PresenceEndpoint {
  channel_id: string;
  type: string;
  since?: string | number;
}

// A file (image, audio, or other) produced/received during a turn. `url` is a signed, time-limited
// /media/{id}?token=... link. The token is valid against any host (its HMAC
// covers media_id:expiry only), but the ORIGIN the server stamps on is only a
// guess — it goes stale whenever the server's public address changes. It is
// normalized to apiBaseUrl at ingress; see src/lib/mediaUrl.ts.
export interface MediaAttachment {
  media_id: string;
  kind: "image" | "audio" | "file";
  mime_type: string;
  filename: string;
  size_bytes: number;
  url: string;
}

export interface ChatEvent {
  type: EventType;
  name?: string;
  args?: Record<string, unknown>;
  content?: string;
  payload?: {
    content?: string;
    text?: string;
    name?: string;
    args?: Record<string, unknown>;
    result?: unknown;
    error?: string;
    role?: string;
    msg_id?: string;
    approval_id?: string;
    tool_name?: string;
    [key: string]: unknown;
  };
  attachments?: MediaAttachment[];
  session_id?: string;
  user_id?: string;
  channel_id?: string;
  timestamp?: string;
  /** Set on what happened in the conversation; a refusal of what this tab just sent has none. */
  event_id?: string;
}

export interface PendingApproval {
  approval_id: string;
  tool_name: string;
  args: Record<string, unknown>;
  created_at?: string;
  /** Uses the person's own account, so only they are asked. */
  own?: boolean;
  /** They have not connected that account yet. */
  connect?: { service: string; title: string };
}

export type ToolPermission = "no_approval" | "approval_required" | "always_approve" | "denied";

// One entry in a live session's tool registry — see
// The server's registered tool and
// GET /engine/sessions/{id}/tools.
export interface SessionTool {
  name: string;
  source: string;
  group: string;
  enabled: boolean;
  always_allowed: boolean;
  mode?: "r" | "w" | "rw";
  criticality?: "low" | "mid" | "high";
  permission?: ToolPermission;
  classified?: boolean;
  pinned?: boolean;
}

export interface Message {
  id: string;
  role: "user" | "agent";
  content: string;
  toolCalls?: {
    name: string;
    args: Record<string, unknown>;
    status: "running" | "done";
    result?: string;
    /** Refused, stopped or ended with an error. */
    failed?: boolean;
  }[];
  attachments?: MediaAttachment[];
  isStreaming?: boolean;
  /** Sent while the agent was still answering; it has not begun with this one. */
  waiting?: boolean;
  /** Someone stopped this answer. */
  stopped?: boolean;
}

export interface ExportMessageData {
    content?: unknown;
    additional_kwargs?: {
        usage_metadata?: {
            input_tokens?: number;
            prompt_tokens?: number;
            output_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
        };
        [key: string]: unknown;
    };
    response_metadata?: {
        model?: string;
        model_name?: string;
        created_at?: string;
        total_duration?: number;
        total_time?: number;
        prompt_eval_count?: number;
        eval_count?: number;
        done_reason?: string;
        token_usage?: {
            prompt_tokens?: number;
            input_tokens?: number;
            completion_tokens?: number;
            output_tokens?: number;
            total_tokens?: number;
            total_time?: number;
        };
        [key: string]: unknown;
    };
    id?: string;
    tool_calls?: {
        name: string;
        args: Record<string, unknown>;
        [key: string]: unknown;
    }[];
    name?: string;
    usage_metadata?: {
        input_tokens?: number;
        output_tokens?: number;
        total_tokens?: number;
    };
}

export interface ExportMessage {
    type: "system" | "human" | "ai" | "tool";
    data: ExportMessageData;
}
