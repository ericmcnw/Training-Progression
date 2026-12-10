"use client";

import { useEffect, useId, useMemo, useState, type CSSProperties } from "react";
import { listKnownSnowRuns, type KnownSnowRun } from "@/app/log/sport-actions";
import { inputStyle } from "@/app/routines/[id]/log/form-ui";
import { snowRunsFromDrafts, snowRunTotals, type SnowRunDraft } from "@/lib/snow-runs";

export default function SnowRunListField({
  sportSlug,
  value,
  onChange,
  spotId,
}: {
  sportSlug: string;
  value: SnowRunDraft[];
  onChange: (next: SnowRunDraft[]) => void;
  /** Saved mountain picked on the form; its runs are suggested first. */
  spotId?: string | null;
}) {
  const listId = useId();
  const [known, setKnown] = useState<KnownSnowRun[]>([]);

  useEffect(() => {
    let cancelled = false;
    listKnownSnowRuns(sportSlug)
      .then((runs) => {
        if (!cancelled) setKnown(runs);
      })
      .catch(() => {
        /* suggestions are optional */
      });
    return () => {
      cancelled = true;
    };
  }, [sportSlug]);

  const suggestions = useMemo(() => {
    if (!spotId) return known;
    const here = known.filter((k) => k.spotIds.includes(spotId));
    return [...here, ...known.filter((k) => !k.spotIds.includes(spotId))];
  }, [known, spotId]);

  const totals = snowRunTotals(snowRunsFromDrafts(value));

  function update(index: number, patch: Partial<SnowRunDraft>) {
    onChange(value.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function setName(index: number, name: string) {
    const row = value[index];
    const match = known.find((k) => k.name.toLowerCase() === name.trim().toLowerCase());
    const fillDistance = match && match.distanceMi !== null && row.distanceMi.trim() === "";
    update(index, { name, ...(fillDistance ? { distanceMi: String(match.distanceMi) } : {}) });
  }

  return (
    <div style={wrap}>
      {value.map((row, i) => (
        <div key={i} style={card}>
          <input
            type="text"
            list={listId}
            placeholder="Run name"
            value={row.name}
            onChange={(e) => setName(i, e.target.value)}
            style={inputStyle}
            aria-label={`Run ${i + 1} name`}
          />
          <div style={numbersRow}>
            <label style={numberCell}>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step="0.1"
                placeholder="0.0"
                value={row.distanceMi}
                onChange={(e) => update(i, { distanceMi: e.target.value })}
                style={{ ...inputStyle, minWidth: 0 }}
                aria-label={`Run ${i + 1} distance in miles`}
              />
              <span style={unit}>mi</span>
            </label>
            <label style={numberCell}>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                placeholder="1"
                value={row.laps}
                onChange={(e) => update(i, { laps: e.target.value })}
                style={{ ...inputStyle, minWidth: 0 }}
                aria-label={`Run ${i + 1} laps`}
              />
              <span style={unit}>{row.laps.trim() === "1" || row.laps.trim() === "" ? "lap" : "laps"}</span>
            </label>
            <button
              type="button"
              onClick={() => onChange(value.filter((_, j) => j !== i))}
              style={removeBtn}
              aria-label={`Remove run ${i + 1}`}
            >
              ×
            </button>
          </div>
        </div>
      ))}

      <datalist id={listId}>
        {suggestions.map((k) => (
          <option key={k.name} value={k.name}>
            {k.distanceMi !== null ? `${k.distanceMi} mi` : undefined}
          </option>
        ))}
      </datalist>

      <div style={footer}>
        <button type="button" onClick={() => onChange([...value, { name: "", distanceMi: "", laps: "1" }])} style={addBtn}>
          + Add run
        </button>
        {totals.laps > 0 ? (
          <span style={totalText}>
            {totals.laps} run{totals.laps === 1 ? "" : "s"}
            {totals.distanceMi > 0 ? ` · ${totals.distanceMi.toFixed(1)} mi` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}

const wrap: CSSProperties = { display: "grid", gap: 8 };
const card: CSSProperties = {
  display: "grid",
  gap: 6,
  padding: 8,
  borderRadius: 12,
  border: "1px solid rgba(255,255,255,0.10)",
  background: "rgba(255,255,255,0.03)",
};
const numbersRow: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr) 44px",
  gap: 6,
  alignItems: "center",
};
const numberCell: CSSProperties = { display: "flex", alignItems: "center", gap: 6, minWidth: 0 };
const unit: CSSProperties = {
  fontSize: 12,
  fontWeight: 800,
  opacity: 0.6,
  textTransform: "none",
  letterSpacing: 0,
  minWidth: 26,
};
const removeBtn: CSSProperties = {
  width: 44,
  padding: 0,
  fontSize: 18,
  lineHeight: 1,
  borderRadius: 10,
  background: "rgba(255,255,255,0.04)",
};
const footer: CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" };
const addBtn: CSSProperties = { fontSize: 13, fontWeight: 800, borderRadius: 10 };
const totalText: CSSProperties = {
  fontSize: 13,
  fontWeight: 800,
  opacity: 0.8,
  textTransform: "none",
  letterSpacing: 0,
};
