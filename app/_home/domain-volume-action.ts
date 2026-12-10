"use server";

import { CHART_RANGE_KEYS, type ChartRangeKey } from "@/lib/activities/chart-range";
import { loadDomainVolume, type DomainVolume } from "./domain-volume";

export async function getDomainVolume(range: ChartRangeKey): Promise<DomainVolume> {
  if (!(CHART_RANGE_KEYS as readonly string[]).includes(range)) throw new Error("Unknown range");
  return loadDomainVolume(range);
}
