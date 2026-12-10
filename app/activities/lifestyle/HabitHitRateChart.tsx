import Link from "next/link";
import type { CSSProperties } from "react";
import type { HabitHitRateData } from "@/lib/activities/habit-hit-rate";

const BAR_COLOR = "rgba(251,191,36,0.9)";

export default function HabitHitRateChart({ title, data }: { title: string; data: HabitHitRateData }) {
  const { habits, untargeted, takeaway } = data;
  return (
    <section style={shell}>
      <div style={{ display: "grid", gap: 6 }}>
        <div style={titleStyle}>{title}</div>
        {takeaway ? <div style={takeawayStyle}>{takeaway}</div> : null}
      </div>

      {habits.length === 0 ? (
        <div style={emptyStyle}>
          None of your lifestyle habits has a target yet. Set one on a habit to see how often you meet it.
        </div>
      ) : (
        <ul style={list}>
          {habits.map((h) => {
            const pct = Math.round((h.hit / h.total) * 100);
            const noun = h.total === 1 ? h.windowNoun : `${h.windowNoun}s`;
            return (
              <li key={h.routineId}>
                <Link
                  href={`/routines/${h.routineId}`}
                  style={row}
                  title={`${h.name}: target ${h.targetLabel}, met ${h.hit} of ${h.total} ${noun}`}
                >
                  <div style={nameCol}>
                    <span style={nameText}>{h.name}</span>
                    <span style={targetText}>{h.targetLabel}</span>
                  </div>
                  <div style={track} aria-hidden>
                    <div style={{ ...fill, width: `${Math.max(pct, h.hit > 0 ? 3 : 0)}%` }} />
                  </div>
                  <div style={valueCol}>
                    <span style={pctText}>{pct}%</span>
                    <span style={countText}>
                      {h.hit}/{h.total} {noun}
                    </span>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      {untargeted.length > 0 ? (
        <div style={untargetedText}>
          No target set: {untargeted.map((u) => `${u.name} (${u.done})`).join(", ")}.
        </div>
      ) : null}
    </section>
  );
}

const shell: CSSProperties = {
  border: "1px solid rgba(255,255,255,0.09)",
  borderRadius: 16,
  padding: "12px 12px 10px",
  background: "linear-gradient(180deg, rgba(255,255,255,0.045), rgba(255,255,255,0.022))",
  boxShadow: "inset 0 1px 0 rgba(255,255,255,0.04)",
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: 10,
  minWidth: 0,
};
const titleStyle: CSSProperties = { fontWeight: 900, fontSize: 13, opacity: 0.92 };
const takeawayStyle: CSSProperties = { fontSize: 13, fontWeight: 700, opacity: 0.8, lineHeight: 1.4 };
const emptyStyle: CSSProperties = { fontSize: 13, fontWeight: 700, opacity: 0.6, lineHeight: 1.4 };
const list: CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 2 };
const row: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(90px, 1.1fr) minmax(0, 2fr) 78px",
  alignItems: "center",
  gap: 10,
  minHeight: 44,
  padding: "4px 6px",
  borderRadius: 10,
  color: "inherit",
  textDecoration: "none",
};
const nameCol: CSSProperties = { display: "grid", gap: 2, minWidth: 0 };
const nameText: CSSProperties = { fontSize: 13, fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const targetText: CSSProperties = { fontSize: 11, fontWeight: 700, opacity: 0.55 };
const track: CSSProperties = { height: 10, borderRadius: 4, background: "rgba(255,255,255,0.07)", overflow: "hidden" };
const fill: CSSProperties = { height: "100%", borderRadius: 4, background: BAR_COLOR };
const valueCol: CSSProperties = { display: "grid", gap: 2, justifyItems: "end" };
const pctText: CSSProperties = { fontSize: 14, fontWeight: 900 };
const countText: CSSProperties = { fontSize: 11, fontWeight: 700, opacity: 0.55, whiteSpace: "nowrap" };
const untargetedText: CSSProperties = { fontSize: 12, fontWeight: 700, opacity: 0.55, lineHeight: 1.4 };
