export const CHART_RANGE_KEYS = ["4w", "12w", "26w", "52w", "all"] as const;
export type ChartRangeKey = (typeof CHART_RANGE_KEYS)[number];

export const CHART_RANGE_LABEL: Record<ChartRangeKey, string> = {
  "4w": "4w",
  "12w": "12w",
  "26w": "6mo",
  "52w": "1y",
  all: "All",
};
