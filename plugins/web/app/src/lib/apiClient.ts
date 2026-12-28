// Typed, per-resource wrapper around apiFetch(). Every method here funnels
// through requestJson(), which itself calls the existing apiFetch() helper —
// so apiFetch stays the single place that knows how to attach the admin
// bearer token, and forgetting it becomes structurally impossible for any
// call site that goes through this client instead of a bare fetch().
import { apiFetch } from "./api";

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function requestJson<T = any>(
  apiBaseUrl: string,
  adminToken: string,
  path: string,
  init?: RequestInit
): Promise<T> {
  const r = await apiFetch(apiBaseUrl, adminToken, path, init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(detailMessage(d?.detail) || `Request failed (${r.status})`, r.status, d);
  return d as T;
}

// FastAPI's `detail` is a string, a {code, message} object (e.g. the model
// catalog's errors) or a list of validation errors — never show "[object Object]".
function detailMessage(detail: unknown): string | null {
  if (!detail) return null;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map(x => (x && typeof x === "object" && "msg" in x ? String(x.msg) : String(x))).join("; ");
  if (typeof detail === "object" && "message" in detail) return String((detail as { message: unknown }).message);
  return null;
}

// Error code from a {code, message} detail, if the route returned one.
export function apiErrorCode(e: unknown): string | null {
  const detail = e instanceof ApiError ? (e.body as { detail?: unknown } | null)?.detail : null;
  return detail && typeof detail === "object" && "code" in detail ? String((detail as { code: unknown }).code) : null;
}

export interface CatalogModel {
  id: string;
  name: string;
  provider: string;
  kind: string;
  context_length: number | null;
  max_output_tokens: number | null;
  input_modalities: string[];
  output_modalities: string[];
  capabilities: string[];
  pricing: { input?: number; output?: number; cache_read?: number; cache_write?: number } | null;
  description: string | null;
  owned_by: string | null;
  created: string | null;
  deprecated: boolean;
  metadata_source: string;
  extra: Record<string, unknown>;
}

export interface CatalogResponse {
  provider: string;
  base_url: string | null;
  fetched_at: string;
  cached: boolean;
  total: number;
  count: number;
  entry_template: Record<string, string>;
  models: CatalogModel[];
}

export interface CatalogQuery {
  provider: string;
  base_url?: string;
  api_key_env?: string;
  region?: string;
  kind?: string;
  q?: string;
  refresh?: boolean;
}

function queryString(params: Record<string, string | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  return qs.toString();
}

const enc = encodeURIComponent;

export function createApiClient(apiBaseUrl: string, adminToken: string) {
  const j = <T = any>(path: string, init?: RequestInit) => requestJson<T>(apiBaseUrl, adminToken, path, init);
  const post = (path: string, body?: unknown) => j(path, { method: "POST", body: body !== undefined ? JSON.stringify(body) : undefined });
  const patch = (path: string, body?: unknown) => j(path, { method: "PATCH", body: body !== undefined ? JSON.stringify(body) : undefined });
  const del = (path: string) => j(path, { method: "DELETE" });

  return {
    env: {
      listAll: () => j("/env/all"),
      list: () => j("/env"),
      set: (key: string, value: string) => post("/env", { key, value }),
      remove: (key: string) => del(`/env/${enc(key)}`),
    },
    config: {
      getAll: () => j("/config"),
      getAgent: () => j("/config/agent"),
      patchAgent: (body: unknown) => patch("/config/agent", body),
      getModel: () => j("/config/model"),
      patchModel: (body: unknown) => patch("/config/model", body),
      listMcpClients: () => j("/config/mcp-clients"),
      addMcpClient: (body: unknown) => post("/config/mcp-clients", body),
      removeMcpClient: (name: string) => del(`/config/mcp-clients/${enc(name)}`),
      importMcpClients: (payload: unknown) => post("/config/mcp-clients/import", { payload }),
      refreshMcpClients: () => post("/config/mcp-clients/refresh"),
      listWorkerAgents: () => j("/config/worker-agents"),
      addWorkerAgent: (body: unknown) => post("/config/worker-agents", body),
      removeWorkerAgent: (name: string) => del(`/config/worker-agents/${enc(name)}`),
      getMemory: () => j("/config/memory"),
      patchMemory: (body: unknown) => patch("/config/memory", body),
      getSummarizer: () => j("/config/summarizer"),
      patchSummarizer: (body: unknown) => patch("/config/summarizer", body),
      getChannelOverride: (channelType: string) => j(`/config/channels/${enc(channelType)}`),
      patchChannelOverride: (channelType: string, body: unknown) => patch(`/config/channels/${enc(channelType)}`, body),
      getSkills: () => j("/config/skills"),
      patchSkills: (body: unknown) => patch("/config/skills", body),
      getNotifications: () => j("/config/notifications"),
      patchNotifications: (body: unknown) => patch("/config/notifications", body),
      // Full schema-driven "Full Config" editor — one generic PATCH for any
      // section not covered by a typed route above (identity, security,
      // node, engine, pairing, chat_history, the tool-config sections,
      // scheduler, media, ui, notifications.sources, heartbeat's
      // non-summarizer fields, ...).
      getSchema: () => j("/config/schema"),
      patchRaw: (section: string, body: unknown) => patch(`/config/raw/${section}`, body),
      reload: () => post("/config/reload"),
      reset: () => post("/config/reset"),
    },
    tools: {
      list: () => j("/tools"),
      get: (mcpName: string) => j(`/tools/${enc(mcpName)}`),
      enableServer: (mcp: string) => patch(`/tools/${enc(mcp)}/enable`),
      disableServer: (mcp: string) => patch(`/tools/${enc(mcp)}/disable`),
      enableTool: (mcp: string, tool: string) => patch(`/tools/${enc(mcp)}/tools/${enc(tool)}/enable`),
      disableTool: (mcp: string, tool: string) => patch(`/tools/${enc(mcp)}/tools/${enc(tool)}/disable`),
    },
    models: {
      list: () => j("/engine/models"),
      add: (body: unknown) => post("/engine/models", body),
      remove: (id: string) => del(`/engine/models/${enc(id)}`),
      setPosition: (position: string, modelId: string) => patch(`/engine/models/positions/${enc(position)}`, { model_id: modelId }),
      switchSessionModel: (sessionId: string, modelId: string) =>
        post(`/engine/sessions/${enc(sessionId)}/model`, { model_id: modelId }),
      // Live provider model lists, cached 1h server-side.
      catalogProviders: () => j("/engine/models/catalog/providers"),
      catalog: (q: CatalogQuery) => j<CatalogResponse>(`/engine/models/catalog?${queryString({ ...q })}`),
    },
    embeddingModels: {
      list: () => j("/engine/embedding-models"),
      add: (body: unknown) => post("/engine/embedding-models", body),
      remove: (id: string) => del(`/engine/embedding-models/${enc(id)}`),
      setDefault: (id: string) => patch("/engine/embedding-models/default", { embedding_model_id: id }),
    },
    imageGenModels: {
      list: () => j("/engine/image-gen-models"),
      add: (body: unknown) => post("/engine/image-gen-models", body),
      remove: (id: string) => del(`/engine/image-gen-models/${enc(id)}`),
      setDefault: (id: string) => patch("/engine/image-gen-models/default", { image_gen_model_id: id }),
    },
    sessionTools: {
      list: (sessionId: string) => j(`/engine/sessions/${enc(sessionId)}/tools`),
      enable: (sessionId: string, tool: string) => patch(`/engine/sessions/${enc(sessionId)}/tools/${enc(tool)}/enable`),
      disable: (sessionId: string, tool: string) => patch(`/engine/sessions/${enc(sessionId)}/tools/${enc(tool)}/disable`),
      enableSelfConfig: (sessionId: string) => post(`/engine/sessions/${enc(sessionId)}/tools/self-config`),
      connectMcpClient: (sessionId: string, body: unknown) => post(`/engine/sessions/${enc(sessionId)}/tools/mcp-client`, body),
      rebuild: (sessionId: string) => post(`/engine/sessions/${enc(sessionId)}/rebuild`),
    },
    engineSessions: {
      list: () => j("/engine/sessions"),
      get: (sessionId: string) => j(`/engine/sessions/${enc(sessionId)}`),
    },
    sessions: {
      deleteEngine: (sessionId: string) => del(`/engine/db/sessions/${enc(sessionId)}`),
      // Same route ChatPage.tsx already polls after "session_ready" — used
      // here so NetworkPage.tsx can surface a "continue this P2P
      // conversation?" approval for a background
      // session nobody has open in Chat.
      listApprovals: (sessionId: string) => j(`/sessions/${enc(sessionId)}/approvals`),
    },
    logs: {
      getLevel: () => j("/logs/level"),
      setLevel: (level: string) => patch("/logs/level", { level }),
    },
    // Peer-to-peer agent network.
    // self is intentionally NOT admin-gated on the backend but routed through here anyway for
    // a single consistent call shape; the rest require adminToken like
    // everything else above.
    network: {
      self: () => j("/api/v1/network/self"),
      pending: () => j("/api/v1/network/pending"),
      accept: (requestId: string) => post(`/api/v1/network/pending/${enc(requestId)}/accept`),
      reject: (requestId: string) => post(`/api/v1/network/pending/${enc(requestId)}/reject`),
      peers: () => j("/api/v1/network/peers"),
      connect: (url: string) => post("/api/v1/network/connect", { url }),
      // Direct WebRTC transport — no tunnel, no
      // public URL on either side; connecting is a 3-call round trip with a
      // human relaying a code between the two calls made on each instance.
      webrtcInvite: () => post("/api/v1/network/webrtc/invite"),
      webrtcAccept: (inviteCode: string) => post("/api/v1/network/webrtc/accept", { invite_code: inviteCode }),
      webrtcComplete: (answerCode: string) => post("/api/v1/network/webrtc/complete", { answer_code: answerCode }),
      webrtcPending: () => j("/api/v1/network/webrtc/pending"),
    },
    // Mobile-device pairing (QR / manual code). exchange is
    // deliberately not called from here: the mobile app calls it directly
    // against the paired server, without an admin token, since it has no
    // credential yet at that point.
    pairing: {
      // grantAdmin: if true, the device that exchanges this code also
      // satisfies require_admin (Environment, Models, MCP, memory, config
      // reload/reset, ...) — not just the chat-scoped routes every device
      // gets by default.
      createCode: (grantAdmin: boolean = false) => post("/api/v1/pairing/codes", { grant_admin: grantAdmin }),
      listDevices: () => j("/api/v1/pairing/devices"),
      revokeDevice: (deviceId: string) => post(`/api/v1/pairing/devices/${enc(deviceId)}/revoke`),
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
