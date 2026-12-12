"use client";

import dynamic from "next/dynamic";
import { useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { contentPad, extrasGrid, panel, panelHeader, statCard, statLabel, statSub, statValue } from "@/app/components/log-summary-styles";
import { formatClock, formatPace, routeCumulativeMi, type StravaDetail, type StravaRoutePoint } from "@/lib/strava-data";

const StravaRouteMap = dynamic(() => import("./StravaRouteMap"), {
  ssr: false,
  loading: () => <div className="climbing-mini-map" />,
});

const LINE = "rgba(96,165,250,0.95)";
const FILL = "rgba(96,165,250,0.14)";

export default function StravaPanels({
  strava,
  isSnow,
  distanceMi,
  gainFt,
  notes,
}: {
  strava: StravaDetail;
  isSnow: boolean;
  distanceMi: number | null;
  gainFt: number | null;
  notes: string | null;
}) {
  const stats = isSnow ? snowStats(strava) : footStats(strava, distanceMi, gainFt);
  const words = [strava.description, strava.privateNote].filter((t): t is string => !!t && !(notes ?? "").includes(t));

  return (
    <>
      {stats.length > 0 || words.length > 0 ? (
        <section style={panel}>
          <div style={panelHeader}>FROM STRAVA</div>
          <div style={{ ...contentPad, display: "grid", gap: 10 }}>
            {stats.length > 0 ? (
              <div style={extrasGrid}>
                {stats.map((s) => (
                  <div key={s.label} style={statCard}>
                    <div style={statLabel}>{s.label}</div>
                    <div style={statValue}>{s.value}</div>
                    {s.sub ? <div style={statSub}>{s.sub}</div> : null}
                  </div>
                ))}
              </div>
            ) : null}
            {words.map((t) => (
              <p key={t} style={quote}>{t}</p>
            ))}
          </div>
        </section>
      ) : null}

      {strava.route ? (
        <section style={panel}>
          <div style={panelHeader}>ROUTE</div>
          <div style={{ ...contentPad, display: "grid", gap: 12 }}>
            <StravaRouteMap route={strava.route} />
            <ElevationProfile route={strava.route} distanceMi={isSnow ? null : distanceMi} />
          </div>
        </section>
      ) : null}

      {!isSnow && strava.splits && strava.splits.length > 1 ? <SplitsPanel splits={strava.splits} /> : null}
      {isSnow && strava.snowRuns ? <SnowRunsPanel runs={strava.snowRuns} /> : null}
    </>
  );
}

type Stat = { label: string; value: string; sub?: string };

function footStats(s: StravaDetail, distanceMi: number | null, gainFt: number | null): Stat[] {
  const out: Stat[] = [];
  if (s.movingSec) {
    const paused = s.elapsedSec && s.elapsedSec - s.movingSec >= 60 ? `${formatClock(s.elapsedSec)} total` : undefined;
    out.push({ label: "Moving", value: formatClock(s.movingSec), sub: paused });
    if (distanceMi && distanceMi > 0) {
      const gap = s.gradeAdjustedMi ? `${formatPace(s.movingSec / s.gradeAdjustedMi)} grade-adjusted` : undefined;
      out.push({ label: "Pace", value: `${formatPace(s.movingSec / distanceMi)} /mi`, sub: gap });
    }
  }
  if (gainFt || s.elevLossFt) out.push({ label: "Up / down", value: `+${gainFt ?? 0} / −${s.elevLossFt ?? 0} ft` });
  if (s.elevHighFt != null) out.push({ label: "High point", value: `${s.elevHighFt.toLocaleString("en-US")} ft`, sub: s.elevLowFt != null ? `low ${s.elevLowFt.toLocaleString("en-US")} ft` : undefined });
  if (s.maxGradePct) out.push({ label: "Steepest", value: `${Math.round(s.maxGradePct)}%` });
  if (s.steps) out.push({ label: "Steps", value: Math.round(s.steps).toLocaleString("en-US") });
  if (s.perceivedExertion) out.push({ label: "Exertion", value: `${s.perceivedExertion}/10` });
  if (s.gear) out.push({ label: "Gear", value: s.gear });
  return out;
}

function snowStats(s: StravaDetail): Stat[] {
  const out: Stat[] = [];
  const snow = s.snow ?? {};
  if (snow.downhillSec) out.push({ label: "Riding", value: formatClock(snow.downhillSec), sub: snow.uphillSec ? `${formatClock(snow.uphillSec)} on lifts` : undefined });
  else if (s.movingSec) out.push({ label: "Moving", value: formatClock(s.movingSec), sub: s.elapsedSec ? `${formatClock(s.elapsedSec)} total` : undefined });
  if (s.maxSpeedMph) out.push({ label: "Top speed", value: `${s.maxSpeedMph} mph` });
  if (snow.downhillMi) out.push({ label: "Downhill", value: `${snow.downhillMi.toFixed(1)} mi` });
  if (s.elevHighFt != null) out.push({ label: "Summit", value: `${s.elevHighFt.toLocaleString("en-US")} ft`, sub: s.elevLowFt != null ? `base ${s.elevLowFt.toLocaleString("en-US")} ft` : undefined });
  if (s.perceivedExertion) out.push({ label: "Exertion", value: `${s.perceivedExertion}/10` });
  return out;
}

const W = 600;
const H = 140;
const PAD_L = 4;
const PAD_B = 18;

// The stored route is simplified, so its length runs short of the recorded
// distance; stretch it to match the number shown everywhere else.
function ElevationProfile({ route, distanceMi }: { route: StravaRoutePoint[]; distanceMi: number | null }) {
  const pts = useMemo(() => {
    const cum = routeCumulativeMi(route);
    const raw = cum[cum.length - 1];
    const k = distanceMi && distanceMi > 0 && raw > 0 ? distanceMi / raw : 1;
    return route
      .map((p, i) => ({ mi: cum[i] * k, ft: p[2] }))
      .filter((p): p is { mi: number; ft: number } => p.ft != null);
  }, [route, distanceMi]);
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  if (pts.length < 2) return null;

  const totalMi = pts[pts.length - 1].mi || 1;
  const lo = Math.min(...pts.map((p) => p.ft));
  const hi = Math.max(...pts.map((p) => p.ft));
  const span = Math.max(hi - lo, 20);
  const x = (mi: number) => PAD_L + (mi / totalMi) * (W - PAD_L - 4);
  const y = (ft: number) => 6 + (1 - (ft - lo) / span) * (H - PAD_B - 10);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.mi).toFixed(1)},${y(p.ft).toFixed(1)}`).join(" ");
  const area = `${line} L${x(totalMi).toFixed(1)},${H - PAD_B} L${PAD_L},${H - PAD_B} Z`;

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const mi = (((e.clientX - box.left) / box.width) * W - PAD_L) / (W - PAD_L - 4) * totalMi;
    let best = 0;
    for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i].mi - mi) < Math.abs(pts[best].mi - mi)) best = i;
    setHover(best);
  };
  const h = hover != null ? pts[hover] : null;

  return (
    <div style={{ position: "relative" }}>
      <div style={{ ...statLabel, marginBottom: 4 }}>Elevation</div>
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        height={H}
        preserveAspectRatio="none"
        style={{ display: "block", touchAction: "pan-y" }}
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={() => setHover(null)}
        role="img"
        aria-label={`Elevation from ${Math.round(lo)} to ${Math.round(hi)} ft over ${totalMi.toFixed(2)} mi`}
      >
        <line x1={PAD_L} x2={W - 4} y1={y(hi)} y2={y(hi)} stroke="rgba(128,128,128,0.18)" vectorEffect="non-scaling-stroke" />
        <line x1={PAD_L} x2={W - 4} y1={H - PAD_B} y2={H - PAD_B} stroke="rgba(128,128,128,0.3)" vectorEffect="non-scaling-stroke" />
        <path d={area} fill={FILL} />
        <path d={line} fill="none" stroke={LINE} strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        {h ? (
          <line x1={x(h.mi)} x2={x(h.mi)} y1={4} y2={H - PAD_B} stroke="rgba(226,232,240,0.6)" vectorEffect="non-scaling-stroke" />
        ) : null}
      </svg>
      <div style={{ display: "flex", justifyContent: "space-between", ...axisInline }}>
        <span>0</span>
        <span>
          high {Math.round(hi).toLocaleString("en-US")} ft · low {Math.round(lo).toLocaleString("en-US")} ft
        </span>
        <span>{totalMi.toFixed(2)} mi</span>
      </div>
      {h ? (
        <div style={{ ...tooltip, left: `${Math.min(Math.max((x(h.mi) / W) * 100, 12), 88)}%` }}>
          {h.mi.toFixed(2)} mi · {Math.round(h.ft).toLocaleString("en-US")} ft
        </div>
      ) : null}
    </div>
  );
}

function SplitsPanel({ splits }: { splits: NonNullable<StravaDetail["splits"]> }) {
  const paces = splits.map((s) => (s.mi > 0 ? s.movingSec / s.mi : 0));
  const fastest = Math.min(...paces.filter((p) => p > 0));
  return (
    <section style={panel}>
      <div style={panelHeader}>SPLITS</div>
      <div style={{ ...contentPad, display: "grid", gap: 6 }}>
        {splits.map((s, i) => {
          const pace = paces[i];
          const pct = pace > 0 ? Math.max(8, Math.round((fastest / pace) * 100)) : 0;
          return (
            <div key={i} style={splitRow}>
              <span style={{ fontWeight: 900 }}>{s.mi >= 0.99 ? `Mile ${i + 1}` : `${s.mi.toFixed(2)} mi`}</span>
              <div style={track} aria-hidden>
                <div style={{ height: "100%", width: `${pct}%`, borderRadius: 4, background: LINE }} />
              </div>
              <span style={valueCol}>
                <span style={{ fontWeight: 800 }}>{pace > 0 ? `${formatPace(pace)} /mi` : "—"}</span>
                <span style={subText}>+{s.gainFt} / −{s.lossFt} ft</span>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SnowRunsPanel({ runs }: { runs: NonNullable<StravaDetail["snowRuns"]> }) {
  const biggest = Math.max(...runs.map((r) => r.verticalFt));
  return (
    <section style={panel}>
      <div style={panelHeader}>RUNS FROM THE GPS TRACK · {runs.length}</div>
      <div style={{ ...contentPad, display: "grid", gap: 6 }}>
        {runs.map((r, i) => (
          <div key={i} style={splitRow}>
            <span style={{ fontWeight: 900 }}>Run {i + 1}</span>
            <div style={track} aria-hidden>
              <div style={{ height: "100%", width: `${Math.max(8, Math.round((r.verticalFt / biggest) * 100))}%`, borderRadius: 4, background: LINE }} />
            </div>
            <span style={valueCol}>
              <span style={{ fontWeight: 800 }}>{r.verticalFt.toLocaleString("en-US")} ft</span>
              <span style={subText}>
                {r.distanceMi.toFixed(2)} mi{r.sec ? ` · ${formatClock(r.sec)}` : ""}{r.topMph ? ` · ${r.topMph} mph` : ""}
              </span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

const quote: CSSProperties = {
  margin: 0,
  padding: "8px 12px",
  borderLeft: "3px solid rgba(96,165,250,0.6)",
  background: "rgba(128,128,128,0.06)",
  borderRadius: 6,
  fontSize: 14,
  lineHeight: 1.45,
  whiteSpace: "pre-wrap",
};

const splitRow: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "64px minmax(0, 1fr) auto",
  alignItems: "center",
  columnGap: 10,
  fontSize: 13.5,
};

const track: CSSProperties = { height: 10, borderRadius: 4, background: "rgba(255,255,255,0.07)", overflow: "hidden" };
const valueCol: CSSProperties = { display: "grid", justifyItems: "end", gap: 1, whiteSpace: "nowrap" };
const subText: CSSProperties = { opacity: 0.6, fontSize: 12, fontWeight: 700 };

const axisInline: CSSProperties = { fontSize: 10.5, fontWeight: 700, opacity: 0.55, marginTop: 2 };

const tooltip: CSSProperties = {
  position: "absolute",
  top: 0,
  transform: "translateX(-50%)",
  padding: "3px 8px",
  borderRadius: 6,
  background: "rgba(15,23,42,0.92)",
  border: "1px solid rgba(148,163,184,0.35)",
  fontSize: 12,
  fontWeight: 800,
  whiteSpace: "nowrap",
  pointerEvents: "none",
};
