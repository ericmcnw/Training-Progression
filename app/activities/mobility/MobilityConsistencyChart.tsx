"use client";

import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import type { MobilityConsistencyData } from "@/lib/activities/mobility-consistency";

// Two panels on one week axis: days done (0–7) on top, pain below on its own
// 0–10 scale. Kept as separate panels rather than one dual-axis plot so the
// two scales can't suggest a correlation the data doesn't carry.

const BAR_COLOR = "rgba(192,132,252,0.9)";
const DAYS_H = 76;
const PAIN_H = 92;

function monthDay(ymd: string) {
  return `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
}

export default function MobilityConsistencyChart({
  title,
  data,
}: {
  title: string;
  data: MobilityConsistencyData;
}) {
  const { weeks, pain, takeaway } = data;
  const n = weeks.length;
  const plotRef = useRef<HTMLDivElement | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  const painPeak = Math.max(0, ...pain.flatMap((l) => l.weekly.filter((v): v is number => v !== null)));
  const painMax = Math.max(4, 2 * Math.ceil(painPeak / 2));
  const xPct = (i: number) => ((i + 0.5) / n) * 100;
  const yPct = (v: number) => (1 - v / painMax) * 100;
  const labelStride = n > 26 ? Math.ceil(n / 6) : n > 12 ? 4 : n > 6 ? 2 : 1;
  const showDots = n <= 26;

  function indexFromPointer(e: PointerEvent<HTMLDivElement>) {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return null;
    const i = Math.floor(((e.clientX - rect.left) / rect.width) * n);
    return Math.max(0, Math.min(n - 1, i));
  }

  const focus = hover ?? n - 1;
  const focusWeek = weeks[focus];

  return (
    <section style={shell}>
      <div style={{ display: "grid", gap: 6 }}>
        <div style={titleStyle}>{title}</div>
        {takeaway ? <div style={takeawayStyle}>{takeaway}</div> : null}
        {pain.length > 1 ? (
          <div style={legendRow}>
            {pain.map((l) => (
              <span key={l.id} style={legendChip}>
                <span style={{ ...legendSwatch, background: l.color }} aria-hidden />
                {l.name}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div style={readout} aria-live="polite">
        <span style={readoutWeek}>
          {focusWeek ? `${monthDay(focusWeek.startYmd)}–${monthDay(focusWeek.endYmd)}${focusWeek.isCurrent ? " (so far)" : ""}` : ""}
        </span>
        <span style={readoutItem}>
          <span style={{ ...legendSwatch, background: BAR_COLOR }} aria-hidden />
          {focusWeek?.daysDone ?? 0} of 7 days
        </span>
        {pain.map((l) => (
          <span key={l.id} style={readoutItem}>
            <span style={{ ...legendSwatch, background: l.color }} aria-hidden />
            {l.name} {l.weekly[focus]?.toFixed(1) ?? "—"}
          </span>
        ))}
      </div>

      <div style={grid}>
        <div style={{ ...yAxis, gridRow: 1, height: DAYS_H }} aria-hidden>
          <span>7</span>
          <span>0</span>
        </div>
        <div
          ref={plotRef}
          style={plotColumn}
          onPointerMove={(e) => setHover(indexFromPointer(e))}
          onPointerDown={(e) => setHover(indexFromPointer(e))}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") setHover(null);
          }}
        >
          <div style={{ ...barsTrack, height: DAYS_H }} role="img" aria-label={`Days with mobility per week, ${title}`}>
            {weeks.map((w, i) => (
              <div key={w.startYmd} style={barSlot}>
                <div
                  style={{
                    ...bar,
                    height: w.daysDone > 0 ? `${(w.daysDone / 7) * 100}%` : 2,
                    background: w.daysDone > 0 ? BAR_COLOR : "rgba(255,255,255,0.12)",
                    opacity: w.isCurrent ? 0.55 : hover === null || hover === i ? 1 : 0.6,
                  }}
                />
              </div>
            ))}
          </div>

          <div style={panelLabel}>{pain.length === 1 ? `${pain[0].name} pain, weekly average` : "Pain, weekly average"}</div>
          <div style={{ ...painArea, height: PAIN_H }}>
            {pain.length === 0 ? (
              <div style={painEmpty}>No pain readings for an active injury in this range.</div>
            ) : (
              <>
                <div style={{ ...gridLine, top: "50%" }} aria-hidden />
                <svg viewBox="0 0 100 100" preserveAspectRatio="none" style={svgFill} aria-hidden>
                  {pain.map((l) => {
                    const pts = l.weekly
                      .map((v, i) => (v === null ? null : `${xPct(i)},${yPct(v)}`))
                      .filter((p): p is string => p !== null);
                    return pts.length > 1 ? (
                      <polyline
                        key={l.id}
                        points={pts.join(" ")}
                        fill="none"
                        stroke={l.color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null;
                  })}
                </svg>
                {pain.flatMap((l) =>
                  l.weekly.map((v, i) =>
                    v !== null && (showDots || i === focus) ? (
                      <span
                        key={`${l.id}-${i}`}
                        aria-hidden
                        style={{
                          ...dot,
                          left: `${xPct(i)}%`,
                          top: `${yPct(v)}%`,
                          background: l.color,
                          width: i === focus ? 10 : 8,
                          height: i === focus ? 10 : 8,
                        }}
                      />
                    ) : null,
                  ),
                )}
              </>
            )}
            {hover !== null ? <div style={{ ...tracker, left: `${xPct(hover)}%` }} aria-hidden /> : null}
          </div>
        </div>
        <div style={{ ...yAxis, gridRow: 2, height: PAIN_H, marginTop: 22 }} aria-hidden>
          {pain.length > 0 ? (
            <>
              <span>{painMax}</span>
              <span>{painMax / 2}</span>
              <span>0</span>
            </>
          ) : null}
        </div>
        <div style={xAxis} aria-hidden>
          {weeks.map((w, i) => (
            <span key={w.startYmd} style={xLabel}>
              {(n - 1 - i) % labelStride === 0 ? monthDay(w.startYmd) : ""}
            </span>
          ))}
        </div>
      </div>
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
  touchAction: "manipulation",
};

const titleStyle: CSSProperties = { fontWeight: 900, fontSize: 13, opacity: 0.92 };
const takeawayStyle: CSSProperties = { fontSize: 13, fontWeight: 700, opacity: 0.8, lineHeight: 1.4 };
const legendRow: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8 };
const legendChip: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontSize: 11,
  fontWeight: 800,
  padding: "4px 8px",
  borderRadius: 999,
  background: "rgba(255,255,255,0.05)",
  border: "1px solid rgba(255,255,255,0.08)",
};
const legendSwatch: CSSProperties = { width: 8, height: 8, borderRadius: 2, display: "inline-block", flexShrink: 0 };

const readout: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "4px 12px",
  fontSize: 12,
  fontWeight: 700,
  minHeight: 18,
};
const readoutWeek: CSSProperties = { fontWeight: 900, opacity: 0.9 };
const readoutItem: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 5, opacity: 0.8 };

const grid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "24px minmax(0, 1fr)",
  columnGap: 6,
  alignItems: "start",
};
const yAxis: CSSProperties = {
  gridColumn: 1,
  display: "flex",
  flexDirection: "column",
  justifyContent: "space-between",
  alignItems: "flex-end",
  fontSize: 11,
  fontWeight: 700,
  opacity: 0.5,
  lineHeight: 1,
};
const plotColumn: CSSProperties = {
  gridColumn: 2,
  gridRow: "1 / span 2",
  position: "relative",
  cursor: "crosshair",
  touchAction: "pan-y",
};
const barsTrack: CSSProperties = {
  display: "flex",
  alignItems: "flex-end",
  borderBottom: "1px solid rgba(255,255,255,0.12)",
};
const barSlot: CSSProperties = {
  flex: "1 1 0",
  minWidth: 0,
  height: "100%",
  display: "flex",
  alignItems: "flex-end",
  justifyContent: "center",
  padding: "0 1px",
};
const bar: CSSProperties = { width: "100%", maxWidth: 28, borderRadius: "4px 4px 0 0" };
const panelLabel: CSSProperties = { fontSize: 11, fontWeight: 800, opacity: 0.55, height: 22, display: "flex", alignItems: "flex-end", paddingBottom: 4 };
const painArea: CSSProperties = {
  position: "relative",
  borderBottom: "1px solid rgba(255,255,255,0.12)",
};
const gridLine: CSSProperties = { position: "absolute", left: 0, right: 0, height: 1, background: "rgba(255,255,255,0.06)" };
const svgFill: CSSProperties = { position: "absolute", inset: 0, width: "100%", height: "100%", overflow: "visible" };
const dot: CSSProperties = {
  position: "absolute",
  borderRadius: "50%",
  transform: "translate(-50%, -50%)",
  boxShadow: "0 0 0 2px #15171c",
  pointerEvents: "none",
};
const tracker: CSSProperties = {
  position: "absolute",
  top: -(DAYS_H + 22),
  bottom: 0,
  width: 1,
  background: "rgba(255,255,255,0.35)",
  pointerEvents: "none",
};
const painEmpty: CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: 12,
  fontWeight: 700,
  opacity: 0.55,
  textAlign: "center",
  padding: "0 8px",
};
const xAxis: CSSProperties = {
  gridColumn: 2,
  gridRow: 3,
  display: "flex",
  marginTop: 4,
};
const xLabel: CSSProperties = {
  flex: "1 1 0",
  minWidth: 0,
  fontSize: 11,
  fontWeight: 700,
  opacity: 0.5,
  textAlign: "center",
  whiteSpace: "nowrap",
  overflow: "visible",
};
