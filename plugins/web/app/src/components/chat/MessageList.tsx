import React, { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Message, MediaAttachment } from "../../types";
import { Icon, Spinner, LogoMark } from "../ui/Icon";

type ToolCall = NonNullable<Message["toolCalls"]>[number];

// Cross-origin media URLs ignore <a download>, so fetch to a blob first and
// fall back to opening the link if CORS blocks the fetch.
async function downloadAttachment(url: string, filename: string): Promise<void> {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const objectUrl = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename || "download";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function argSummary(args: Record<string, unknown>): string {
  const vals = Object.values(args ?? {});
  const first = vals.find(v => typeof v === "string" && v.trim()) as string | undefined;
  const text = first ?? (vals.length ? JSON.stringify(args) : "");
  return text.replace(/\s+/g, " ").slice(0, 140);
}

function resultSummary(result?: string): string {
  if (!result) return "";
  const line = result.trim().split("\n").find(l => l.trim()) ?? "";
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

const ToolCallCard: React.FC<{ call: ToolCall; awaitingApproval: boolean }> = ({ call, awaitingApproval }) => {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const running = call.status === "running";
  const tone = awaitingApproval ? "var(--warning)" : running ? "var(--accent-cyan)" : call.failed ? "var(--text-muted)" : "var(--success)";
  const toneBg = awaitingApproval ? "var(--warning-soft)" : running ? "rgba(34,211,238,.12)" : call.failed ? "rgba(255,255,255,.07)" : "var(--success-soft)";
  const status = awaitingApproval ? "Waiting for you" : running ? "Running…" : resultSummary(call.result) || "Done";

  return (
    <div style={{
      borderRadius: 12, overflow: "hidden",
      border: `1px solid ${awaitingApproval ? "rgba(251,191,36,.35)" : "rgba(255,255,255,.09)"}`,
      background: awaitingApproval ? "rgba(251,191,36,.06)" : "rgba(255,255,255,.035)",
    }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        style={{
          width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "9px 12px",
          background: "transparent", border: 0, cursor: "pointer", fontSize: 13, textAlign: "left", minHeight: 40,
        }}
      >
        <span style={{ flex: "0 0 20px", height: 20, borderRadius: 6, background: toneBg, color: tone, display: "flex", alignItems: "center", justifyContent: "center" }}>
          {awaitingApproval ? <Icon name="shield" size={12} strokeWidth={2.6} /> : running ? <Spinner size={11} /> : <Icon name={call.failed ? "close" : "check"} size={12} strokeWidth={3} />}
        </span>
        <span className="mono" style={{ color: "#E6E8EF", flexShrink: 0 }}>{call.name}</span>
        <span className="mono" style={{ color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flex: 1 }}>
          {argSummary(call.args)}
        </span>
        <span style={{ color: awaitingApproval ? "var(--warning)" : "var(--text-muted)", fontSize: 12, whiteSpace: "nowrap", fontWeight: awaitingApproval ? 600 : 400, maxWidth: "40%", overflow: "hidden", textOverflow: "ellipsis" }}>
          {status}
        </span>
        <Icon name="chevronDown" size={14} style={{ color: "var(--text-muted)", transform: open ? "rotate(180deg)" : undefined, transition: "transform .15s", flexShrink: 0 }} />
      </button>
      {open && (
        <div style={{ borderTop: "1px solid var(--line)", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
          {call.args && Object.keys(call.args).length > 0 && (
            <div>
              <div className="section-label">Input</div>
              <pre className="mono" style={{ margin: 0, padding: 10, borderRadius: 10, background: "var(--bg-sunken)", fontSize: 12, color: "#D6CCFF", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 240, overflow: "auto" }}>
                {JSON.stringify(call.args, null, 2)}
              </pre>
            </div>
          )}
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span className="section-label">Output</span>
              {call.result && (
                <button className="btn btn-quiet btn-sm" onClick={() => {
                  navigator.clipboard.writeText(call.result ?? "").then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); }).catch(() => {});
                }}>
                  <Icon name={copied ? "check" : "copy"} size={13} /> {copied ? "Copied" : "Copy"}
                </button>
              )}
            </div>
            <pre className="mono" style={{ margin: 0, padding: 10, borderRadius: 10, background: "var(--bg-sunken)", fontSize: 12, color: "var(--text-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 320, overflow: "auto" }}>
              {call.result || (running ? (awaitingApproval ? "Waiting for your decision below." : "Still running…") : "No output.")}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};

const Attachment: React.FC<{ a: MediaAttachment; onZoom: (a: MediaAttachment) => void }> = ({ a, onZoom }) =>
  a.kind === "image" ? (
    <button type="button" onClick={() => onZoom(a)} aria-label={`Open ${a.filename}`} style={{ padding: 0, border: 0, background: "none", cursor: "zoom-in" }}>
      <img src={a.url} alt={a.filename} style={{ maxWidth: 320, maxHeight: 280, borderRadius: 12, border: "1px solid var(--line)", display: "block" }} />
    </button>
  ) : (
    <button type="button" onClick={() => downloadAttachment(a.url, a.filename)} title={`Download ${a.filename}`} style={{
      display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", borderRadius: 12, cursor: "pointer",
      border: "1px solid var(--line)", background: "var(--glass)", textAlign: "left", maxWidth: 320,
    }}>
      <Icon name={a.kind === "audio" ? "audio" : "file"} size={20} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
      <span style={{ minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 13, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.filename}</span>
        <span style={{ display: "block", fontSize: 12, color: "var(--text-muted)" }}>{formatFileSize(a.size_bytes)} · download</span>
      </span>
    </button>
  );

interface MessageListProps {
  messages: Message[];
  sessionKey: string | null;
  isBackendProcessing: boolean;
  awaitingToolNames: Set<string>;
  topSentinelRef?: React.RefObject<HTMLDivElement | null>;
  isLoadingEarlier?: boolean;
  isLoadingHistory?: boolean;
  retryNote?: string | null;
  emptyHint: React.ReactNode;
}

export const MessageList: React.FC<MessageListProps> = ({
  messages, sessionKey, isBackendProcessing, awaitingToolNames, topSentinelRef, isLoadingEarlier, isLoadingHistory, retryNote, emptyHint,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrolledUpRef = useRef(false);
  const prevCountRef = useRef(messages.length);
  const [showJump, setShowJump] = useState(false);
  const [zoom, setZoom] = useState<MediaAttachment | null>(null);

  const jumpToBottom = (smooth: boolean) => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    scrolledUpRef.current = false;
    setShowJump(false);
  };

  useEffect(() => {
    const added = messages.length > prevCountRef.current;
    const userSent = added && messages[messages.length - 1]?.role === "user";
    prevCountRef.current = messages.length;
    if (userSent || !scrolledUpRef.current) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      if (userSent) { scrolledUpRef.current = false; setShowJump(false); }
    }
  }, [messages, sessionKey]);

  // An approval above the message box makes the conversation shorter: keep its end in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const watch = new ResizeObserver(() => { if (!scrolledUpRef.current) el.scrollTop = el.scrollHeight; });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setZoom(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom]);

  return (
    <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
      <section
        ref={scrollRef}
        aria-label="Conversation"
        aria-live="polite"
        className="overflow-y-auto"
        onScroll={e => {
          const el = e.currentTarget;
          const up = el.scrollHeight - el.scrollTop - el.clientHeight > 120;
          scrolledUpRef.current = up;
          setShowJump(up);
        }}
        style={{ flex: 1, overflowY: "auto", padding: "28px 24px 12px" }}
      >
        <div style={{ maxWidth: 780, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
          <div ref={topSentinelRef} style={{ height: 1 }} />
          {(isLoadingEarlier || isLoadingHistory) && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <span className="badge badge-gray"><Spinner size={12} /> {isLoadingHistory ? "Loading conversation…" : "Loading earlier messages…"}</span>
            </div>
          )}

          {messages.length === 0 && !isLoadingHistory && (
            <div style={{ textAlign: "center", padding: "12vh 16px 0", color: "var(--text-muted)", display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
              <LogoMark size={44} />
              {emptyHint}
            </div>
          )}

          {messages.map(msg => msg.role === "user" ? (
            <div key={msg.id} className="animate-rise" style={{
              alignSelf: "flex-end", maxWidth: "78%", padding: "11px 16px", borderRadius: "18px 18px 6px 18px",
              background: "rgba(139,92,246,0.18)", border: "1px solid rgba(139,92,246,0.30)",
              whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 14.5, opacity: msg.waiting ? 0.65 : 1,
            }}>
              {msg.content}
              {msg.waiting && <div style={{ marginTop: 4, fontSize: 12, color: "var(--text-muted)" }}>Waiting for the current answer</div>}
            </div>
          ) : (
            <div key={msg.id} style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
              <span aria-hidden="true" style={{
                flex: "0 0 28px", height: 28, borderRadius: 9, background: "var(--accent-gradient)",
                display: "flex", alignItems: "center", justifyContent: "center", marginTop: 2,
              }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#05060A" strokeWidth="3" strokeLinecap="round"><circle cx="12" cy="12" r="6" /></svg>
              </span>
              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 10 }}>
                {msg.toolCalls?.map((tc, i) => (
                  <ToolCallCard key={i} call={tc} awaitingApproval={tc.status === "running" && awaitingToolNames.has(tc.name)} />
                ))}
                {msg.content ? (
                  <div className={`prose-agent${msg.isStreaming ? " is-streaming" : ""}`}>
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
                        // A link, not a picture: loading an address a model wrote would tell that site what it was asked to say.
                        img: ({ src, alt }) => <a href={typeof src === "string" ? src : undefined} target="_blank" rel="noopener noreferrer">{alt || "Picture"}</a>,
                        table: ({ children }) => <div style={{ overflowX: "auto", margin: "8px 0" }}><table>{children}</table></div>,
                      }}
                    >
                      {msg.isStreaming ? msg.content.trimEnd() : msg.content}
                    </ReactMarkdown>
                  </div>
                ) : msg.isStreaming && !msg.toolCalls?.some(t => t.status === "running") ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 13 }}>
                    <Spinner size={13} /> {retryNote ?? (isBackendProcessing ? "Thinking…" : "Writing…")}
                  </div>
                ) : null}
                {msg.stopped && <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Stopped</div>}
                {!!msg.attachments?.length && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {msg.attachments.map(a => <Attachment key={a.media_id} a={a} onZoom={setZoom} />)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {showJump && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => jumpToBottom(true)} style={{
          position: "absolute", bottom: 12, left: "50%", transform: "translateX(-50%)", background: "var(--bg-elevated)", boxShadow: "var(--shadow-pop)",
        }}>
          <Icon name="chevronDown" size={14} /> Latest
        </button>
      )}

      {zoom && (
        <div role="dialog" aria-label={zoom.filename} onClick={() => setZoom(null)} className="animate-fade-in" style={{
          position: "fixed", inset: 0, zIndex: 60, background: "rgba(2,3,8,.88)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24,
        }}>
          <div style={{ position: "absolute", top: 16, right: 16, display: "flex", gap: 8 }}>
            <button className="btn btn-ghost btn-icon" aria-label="Download image" onClick={e => { e.stopPropagation(); downloadAttachment(zoom.url, zoom.filename); }}><Icon name="download" /></button>
            <button className="btn btn-ghost btn-icon" aria-label="Close" onClick={() => setZoom(null)}><Icon name="close" /></button>
          </div>
          <img src={zoom.url} alt={zoom.filename} onClick={e => e.stopPropagation()} style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 12 }} />
        </div>
      )}
    </div>
  );
};
