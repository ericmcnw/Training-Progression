import Link from "next/link";
import type { CSSProperties } from "react";
import { CHART_RANGE_KEYS, CHART_RANGE_LABEL, type ChartRangeKey } from "@/lib/activities/chart-range-keys";

type Props = {
  current: ChartRangeKey;
  label?: string;
} & (
  | { hrefFor: (key: ChartRangeKey) => string; onSelect?: never; pending?: never }
  | { onSelect: (key: ChartRangeKey) => void; pending?: boolean; hrefFor?: never }
);

export default function ChartRangePills(props: Props) {
  const { current, label = "Chart range" } = props;
  return (
    <div style={rowStyle} role="group" aria-label={label}>
      <span style={labelStyle}>{label}</span>
      {CHART_RANGE_KEYS.map((key) => {
        const style = current === key ? pillSelectStyle : pillStyle;
        if (props.hrefFor) {
          return (
            <Link key={key} href={props.hrefFor(key)} style={style} scroll={false}>
              {CHART_RANGE_LABEL[key]}
            </Link>
          );
        }
        return (
          <button
            key={key}
            type="button"
            className="chartRangePill"
            aria-pressed={current === key}
            disabled={props.pending}
            onClick={() => props.onSelect(key)}
            style={{ ...style, opacity: props.pending && current !== key ? 0.6 : 1 }}
          >
            {CHART_RANGE_LABEL[key]}
          </button>
        );
      })}
    </div>
  );
}

const rowStyle: CSSProperties = {
  display: "flex",
  gap: 6,
  alignItems: "center",
  flexWrap: "wrap",
};

const labelStyle: CSSProperties = {
  fontSize: 11,
  fontWeight: 900,
  letterSpacing: 0.5,
  opacity: 0.55,
  textTransform: "uppercase",
  marginRight: 4,
};

const pillStyle: CSSProperties = {
  padding: "5px 10px",
  borderRadius: 999,
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "rgba(255,255,255,0.12)",
  background: "rgba(255,255,255,0.04)",
  color: "inherit",
  fontSize: 12,
  fontWeight: 800,
  lineHeight: 1.3,
  textDecoration: "none",
  whiteSpace: "nowrap",
};

const pillSelectStyle: CSSProperties = {
  ...pillStyle,
  background: "rgba(120,190,255,0.15)",
  borderColor: "rgba(120,190,255,0.45)",
  color: "rgba(191,219,254,0.98)",
};
