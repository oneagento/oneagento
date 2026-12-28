import React, { useEffect } from "react";
import { createPortal } from "react-dom";
import { useIsMobile } from "../../lib/useIsMobile";

export const CloseIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const SIZE_WIDTH: Record<"sm" | "md" | "lg" | "xl", number> = {
  sm: 420,
  md: 560,
  lg: 760,
  xl: 960,
};

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  size?: "sm" | "md" | "lg" | "xl";
  footer?: React.ReactNode;
  children: React.ReactNode;
  closeOnBackdrop?: boolean;
  /** Renders above a base-level modal instead of at the base z-index — use for popups opened on top of an already-open modal (e.g. an "Add X" form over the Settings hub). */
  stacked?: boolean;
}

const BASE_Z = 1000;
const STACKED_Z = 1100;

export const Modal: React.FC<ModalProps> = ({
  open, onClose, title, subtitle, size = "md", footer, children,
  closeOnBackdrop = true, stacked = false,
}) => {
  const isMobile = useIsMobile();
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      onClick={closeOnBackdrop ? onClose : undefined}
      style={{
        position: "fixed", inset: 0, background: "rgba(0,0,0,.6)",
        display: "flex", alignItems: "center", justifyContent: "center",
        zIndex: stacked ? STACKED_Z : BASE_Z, backdropFilter: "blur(4px)",
        padding: isMobile ? 0 : 20,
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={e => e.stopPropagation()}
        style={{
          background: "var(--bg-elevated)", border: isMobile ? "none" : "1px solid var(--bg-border)",
          borderRadius: isMobile ? 0 : 14, width: "100%", maxWidth: isMobile ? "100%" : SIZE_WIDTH[size],
          height: isMobile ? "100%" : undefined,
          maxHeight: isMobile ? "100%" : "85vh", boxShadow: isMobile ? "none" : "0 24px 48px rgba(0,0,0,.5)",
          display: "flex", flexDirection: "column", overflow: "hidden",
        }}
      >
        <div style={{
          display: "flex", alignItems: "center", justifyContent: "space-between",
          padding: isMobile ? "16px 16px 12px" : "20px 24px 16px", flexShrink: 0,
        }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "var(--text-primary)" }}>{title}</h2>
            {subtitle && (
              <p style={{ margin: "4px 0 0", fontSize: 11, color: "var(--text-muted)" }}>{subtitle}</p>
            )}
          </div>
          <button
            onClick={onClose}
            style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", padding: isMobile ? 10 : 4, margin: isMobile ? -10 : 0, flexShrink: 0 }}
            title="Close"
          >
            <CloseIcon />
          </button>
        </div>

        <div style={{ overflowY: "auto", flex: 1, padding: isMobile ? "0 16px 16px" : "0 24px 24px" }}>
          {children}
        </div>

        {footer && (
          <div style={{
            display: "flex", justifyContent: "flex-end", gap: 8,
            padding: isMobile ? "12px 16px" : "14px 24px", borderTop: "1px solid var(--bg-border)", flexShrink: 0,
          }}>
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};

// Repeated section-label + card pairing used throughout the Settings hub's
// panels.
export const ModalSection: React.FC<{ label: string; badge?: React.ReactNode; note?: React.ReactNode; children: React.ReactNode }> = ({
  label, badge, note, children,
}) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 20 }}>
    <div className="section-label" style={{ margin: 0, display: "flex", alignItems: "center", gap: 8 }}>
      {label}
      {badge}
    </div>
    {note && <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>{note}</p>}
    <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {children}
    </div>
  </div>
);
