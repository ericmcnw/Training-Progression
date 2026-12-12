import type { CSSProperties } from "react";
import { formatAppDate } from "@/lib/dates";
import { SectionCard } from "@/app/progress/ui";
import { formatVerticalFt, type SnowRunSummary } from "@/lib/snow-runs";

const TOP_RUNS = 8;

export default function SnowRunsSection({
  title,
  summary,
  accent,
}: {
  title: string;
  summary: SnowRunSummary;
  accent: string;
}) {
  const { runs, biggestDay } = summary;
  const top = runs.slice(0, TOP_RUNS);
  const maxLaps = top[0]?.laps ?? 1;

  return (
    <SectionCard title={title}>
      {summary.days === 0 ? (
        <div style={emptyStyle}>No runs logged in this range.</div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          <div style={statsRow}>
            {summary.laps > 0 ? <Stat value={String(summary.laps)} label={summary.laps === 1 ? "run" : "runs"} /> : null}
            {summary.verticalFt > 0 ? <Stat value={summary.verticalFt.toLocaleString("en-US")} label="ft vertical" /> : null}
            {summary.distanceMi > 0 ? <Stat value={summary.distanceMi.toFixed(1)} label="mi" /> : null}
            <Stat value={String(summary.days)} label={summary.days === 1 ? "day" : "days"} />
            {biggestDay && summary.days > 1 ? (
              <Stat
                value={biggestDay.verticalFt > 0 ? formatVerticalFt(biggestDay.verticalFt) : `${biggestDay.laps} runs`}
                label={`best day, ${formatAppDate(biggestDay.at, { month: "short", day: "numeric" })}`}
              />
            ) : null}
          </div>

          {top.length > 0 ? (
            <ul style={list}>
              {top.map((run) => (
                <li key={run.name.toLowerCase()} style={row}>
                  <div style={nameCol}>
                    <span style={nameText}>{run.name}</span>
                    <span style={subText}>
                      {run.distanceMi !== undefined ? `${run.distanceMi} mi · ` : ""}last{" "}
                      {formatAppDate(run.lastAt, { month: "short", day: "numeric" })}
                    </span>
                  </div>
                  <div style={track} aria-hidden>
                    <div
                      style={{
                        height: "100%",
                        borderRadius: 4,
                        background: accent,
                        width: `${Math.max(4, Math.round((run.laps / maxLaps) * 100))}%`,
                      }}
                    />
                  </div>
                  <div style={valueCol}>
                    <span style={valueText}>{run.laps}×</span>
                    <span style={subText}>
                      {run.days} {run.days === 1 ? "day" : "days"}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          {runs.length > TOP_RUNS ? <div style={subText}>+{runs.length - TOP_RUNS} more runs ridden.</div> : null}
        </div>
      )}
    </SectionCard>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div style={{ display: "grid", gap: 2 }}>
      <span style={statValue}>{value}</span>
      <span style={statLabel}>{label}</span>
    </div>
  );
}

const emptyStyle: CSSProperties = { fontSize: 13, fontWeight: 700, opacity: 0.6 };
const statsRow: CSSProperties = { display: "flex", gap: 20, flexWrap: "wrap", alignItems: "flex-end" };
const statValue: CSSProperties = { fontSize: 22, fontWeight: 900, lineHeight: 1 };
const statLabel: CSSProperties = { fontSize: 11, fontWeight: 800, opacity: 0.55 };
const list: CSSProperties = { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 };
const row: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(96px, 1.2fr) minmax(0, 2fr) 56px",
  alignItems: "center",
  gap: 10,
};
const nameCol: CSSProperties = { display: "grid", gap: 2, minWidth: 0 };
const nameText: CSSProperties = {
  fontSize: 13,
  fontWeight: 800,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};
const subText: CSSProperties = { fontSize: 11, fontWeight: 700, opacity: 0.55, whiteSpace: "nowrap" };
const track: CSSProperties = { height: 10, borderRadius: 4, background: "rgba(255,255,255,0.07)", overflow: "hidden" };
const valueCol: CSSProperties = { display: "grid", gap: 2, justifyItems: "end" };
const valueText: CSSProperties = { fontSize: 14, fontWeight: 900 };
