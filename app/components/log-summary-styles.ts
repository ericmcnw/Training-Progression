import type { CSSProperties } from "react";

// Panel + stat-card tokens shared by the log view and its sub-panels.

export const panel: CSSProperties = {
  border: "1px solid rgba(128,128,128,0.35)",
  borderRadius: 12,
  overflow: "hidden",
};

export const panelHeader: CSSProperties = {
  padding: "10px 14px",
  background: "rgba(128,128,128,0.14)",
  borderBottom: "1px solid rgba(128,128,128,0.25)",
  fontWeight: 900,
  fontSize: 12,
  letterSpacing: 0.3,
};

export const contentPad: CSSProperties = {
  padding: 14,
};

export const statCard: CSSProperties = {
  border: "1px solid rgba(128,128,128,0.3)",
  borderRadius: 10,
  padding: 12,
  background: "rgba(128,128,128,0.05)",
};

export const statLabel: CSSProperties = {
  fontSize: 11,
  fontWeight: 800,
  opacity: 0.72,
  textTransform: "uppercase",
};

export const statValue: CSSProperties = {
  marginTop: 6,
  fontSize: 18,
  fontWeight: 900,
};

export const statSub: CSSProperties = {
  marginTop: 2,
  fontSize: 11,
  fontWeight: 700,
  opacity: 0.65,
};

export const extrasGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
  gap: 8,
};
