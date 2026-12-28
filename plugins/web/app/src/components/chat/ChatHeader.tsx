import React, { useEffect, useRef, useState } from "react";
import { PresenceEndpoint, SessionState } from "../../types";
import { Icon, Spinner } from "../ui/Icon";
import { StatusPill } from "../ui/primitives";
import { channelLabel, formatTokens } from "../../lib/format";

export interface ModelEntry {
  id: string;
  provider: string;
  model_name: string;
}

function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("mousedown", onDown); };
  }, [open, close]);
  return ref;
}

const menuStyle: React.CSSProperties = {
  position: "absolute", right: 0, top: "calc(100% + 6px)", minWidth: 260, zIndex: 30,
  background: "#0E1018", border: "1px solid var(--line-strong)", borderRadius: 14, boxShadow: "var(--shadow-pop)",
  padding: 6, display: "flex", flexDirection: "column", gap: 2,
};

const itemStyle = (active = false): React.CSSProperties => ({
  display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "8px 10px", minHeight: 40,
  border: 0, borderRadius: 10, cursor: "pointer", textAlign: "left", fontSize: 13.5,
  background: active ? "var(--brand-soft)" : "transparent", color: "var(--text-primary)",
});

interface ChatHeaderProps {
  title: string;
  sessionId: string | null;
  sessionState: SessionState | null;
  presence: PresenceEndpoint[];
  ownChannelId: string;
  tokens: number;
  models: ModelEntry[];
  defaultModelId: string;
  currentModelId: string;
  switchingModel: boolean;
  onSwitchModel: (id: string) => void;
  onSummarize: () => void;
  summarizing: boolean;
  onDelete: () => void;
  onBack?: () => void;
}

export const ChatHeader: React.FC<ChatHeaderProps> = ({
  title, sessionId, sessionState, presence, ownChannelId, tokens, models, defaultModelId, currentModelId,
  switchingModel, onSwitchModel, onSummarize, summarizing, onDelete, onBack,
}) => {
  const [modelOpen, setModelOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const modelRef = useDismiss(modelOpen, () => setModelOpen(false));
  const moreRef = useDismiss(moreOpen, () => { setMoreOpen(false); setConfirmDelete(false); });

  const effectiveId = currentModelId || defaultModelId;
  const model = models.find(m => m.id === effectiveId);

  const others = presence.filter(p => p.channel_id !== ownChannelId);

  return (
    <header style={{
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 16px",
      padding: "12px 24px", borderBottom: "1px solid rgba(255,255,255,0.08)", flexShrink: 0,
    }}>
      {onBack && (
        <button className="btn btn-quiet btn-icon" aria-label="Back to sessions" onClick={onBack}><Icon name="chevronLeft" size={18} /></button>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: "1 1 240px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: 16, fontWeight: 600, letterSpacing: "-0.01em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</h1>
          {sessionState === "running" && <StatusPill tone="busy" dot>Thinking</StatusPill>}
          {sessionState === "awaiting_approval" && <StatusPill tone="warn" dot>Waiting on you</StatusPill>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, color: "var(--text-muted)", flexWrap: "wrap" }}>
          {!sessionId && <span>New conversation · starts with your first message</span>}
          {sessionId && sessionId !== title && <span className="mono">{sessionId}</span>}
          {sessionId && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span className="dot" style={{ width: 6, height: 6, background: "var(--success)" }} />Web (you)
            </span>
          )}
          {others.map(p => (
            <span key={p.channel_id} style={{ display: "inline-flex", alignItems: "center", gap: 5 }} title={p.channel_id}>
              <span className="dot" style={{ width: 6, height: 6, background: "var(--success)" }} />{channelLabel(p.type)}
            </span>
          ))}
          {tokens > 0 && <span title="Total tokens used in this session">{formatTokens(tokens)} tokens</span>}
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div ref={modelRef} style={{ position: "relative" }}>
          <button
            type="button" aria-haspopup="listbox" aria-expanded={modelOpen} disabled={!sessionId || switchingModel}
            onClick={() => setModelOpen(o => !o)}
            title={sessionId ? "Model for this session" : "Pick a model after the session starts"}
            style={{
              display: "flex", alignItems: "center", gap: 10, height: 40, padding: "0 12px", borderRadius: 12,
              border: "1px solid var(--line-strong)", background: "var(--glass)", cursor: sessionId ? "pointer" : "default",
              opacity: sessionId ? 1 : 0.6,
            }}
          >
            <span style={{ width: 22, height: 22, borderRadius: 7, background: "var(--info-soft)", color: "var(--info)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700 }}>
              {(model?.provider || "?")[0].toUpperCase()}
            </span>
            <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", lineHeight: 1.2 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{effectiveId || "Default model"}</span>
              {model && <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{model.provider} · {model.model_name}</span>}
            </span>
            {switchingModel ? <Spinner size={13} /> : <Icon name="chevronDown" size={14} style={{ color: "var(--text-muted)" }} />}
          </button>
          {modelOpen && (
            <div role="listbox" aria-label="Choose model" style={menuStyle} className="animate-fade-in">
              <div style={{ padding: "4px 10px 6px", fontSize: 12, color: "var(--text-muted)" }}>Switches only this session, right away.</div>
              {models.map(m => (
                <button key={m.id} role="option" aria-selected={m.id === effectiveId} style={itemStyle(m.id === effectiveId)}
                  onClick={() => { setModelOpen(false); if (m.id !== effectiveId) onSwitchModel(m.id); }}>
                  <span style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: 600 }}>{m.id}{m.id === defaultModelId && <span style={{ fontWeight: 400, color: "var(--text-muted)" }}> · default</span>}</span>
                    <span style={{ fontSize: 12, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.provider} · {m.model_name}</span>
                  </span>
                  {m.id === effectiveId && <Icon name="check" size={15} style={{ color: "var(--brand-400)" }} />}
                </button>
              ))}
              {models.length === 0 && <div style={{ padding: 10, fontSize: 13, color: "var(--text-muted)" }}>No models registered. Add one in Settings › Models.</div>}
            </div>
          )}
        </div>

        <div ref={moreRef} style={{ position: "relative" }}>
          <button className="btn btn-ghost btn-icon" aria-label="Session options" aria-haspopup="menu" aria-expanded={moreOpen}
            disabled={!sessionId} onClick={() => setMoreOpen(o => !o)} style={{ height: 40, width: 40, borderRadius: 12 }}>
            <Icon name="more" size={18} />
          </button>
          {moreOpen && sessionId && (
            <div role="menu" style={menuStyle} className="animate-fade-in">
              <button role="menuitem" style={itemStyle()} disabled={summarizing} onClick={() => { onSummarize(); setMoreOpen(false); }}>
                {summarizing ? <Spinner size={15} /> : <Icon name="logs" size={15} />}
                <span style={{ display: "flex", flexDirection: "column" }}>Summarize now<span style={{ fontSize: 12, color: "var(--text-muted)" }}>Compress older messages to free context</span></span>
              </button>
              <button role="menuitem" style={itemStyle()} onClick={() => { navigator.clipboard.writeText(sessionId).catch(() => {}); setMoreOpen(false); }}>
                <Icon name="copy" size={15} /> Copy session ID
              </button>
              <div style={{ height: 1, background: "var(--line)", margin: "4px 0" }} />
              {confirmDelete ? (
                <div style={{ padding: "6px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
                  <span style={{ fontSize: 13 }}>Delete this conversation and its history?</span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="btn btn-danger btn-sm" onClick={() => { setMoreOpen(false); setConfirmDelete(false); onDelete(); }}>Delete</button>
                    <button className="btn btn-quiet btn-sm" onClick={() => setConfirmDelete(false)}>Cancel</button>
                  </div>
                </div>
              ) : (
                <button role="menuitem" style={{ ...itemStyle(), color: "var(--error)" }} onClick={() => setConfirmDelete(true)}>
                  <Icon name="trash" size={15} /> Delete conversation
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
