// Key metrics: the library of metric definitions (core + per sector), the template each sector
// starts from, and helpers to read, write, format and compare metric values across companies.
import { money, num, pct } from "./format";
import { getPath, setPath } from "./model";
import { SECTOR_KEYS, SECTOR_METRICS } from "./metric-library";
import type { KeyMetric, MetricUnit, Startup } from "./types";

export interface MetricDef {
  key: string;
  label: string;
  unit: MetricUnit;
  higherIsBetter: boolean | null;
  definition: string;
  whyItMatters?: string;
  benchmark?: string;
  /** Core metrics live in an existing dossier field, so there is a single place to edit them. */
  path?: string;
  custom?: boolean;
}

/** Metrics every company has, stored in the dossier fields they already use. */
export const CORE_METRICS: MetricDef[] = [
  { key: "arr", label: "ARR", unit: "$", higherIsBetter: true, path: "traction.arr",
    definition: "Annual recurring revenue: current monthly recurring revenue × 12, contracted and live." },
  { key: "growth_mom", label: "MoM revenue growth", unit: "%", higherIsBetter: true, path: "traction.growthMoM",
    definition: "Average month-over-month growth of recurring revenue over the last 3–6 months." },
  { key: "customers", label: "Paying customers", unit: "#", higherIsBetter: true, path: "traction.customers",
    definition: "Number of customers currently paying." },
  { key: "nrr", label: "Net revenue retention", unit: "%", higherIsBetter: true, path: "traction.nrr",
    definition: "Revenue today from customers of 12 months ago ÷ their revenue then, including expansion and churn." },
  { key: "gross_margin", label: "Gross margin", unit: "%", higherIsBetter: true, path: "traction.grossMargin",
    definition: "(Revenue − cost of goods sold) ÷ revenue." },
  { key: "burn", label: "Monthly net burn", unit: "$", higherIsBetter: false, path: "traction.burn",
    definition: "Net cash spent per month (cash out − cash in)." },
  { key: "runway", label: "Runway", unit: "months", higherIsBetter: true, path: "traction.runwayMonths",
    definition: "Months of cash left at the current net burn." },
  { key: "employees", label: "Employees", unit: "#", higherIsBetter: null, path: "employees",
    definition: "Full-time employees." },
  { key: "total_raised", label: "Raised to date", unit: "$", higherIsBetter: null, path: "round.totalRaised",
    definition: "Total equity and SAFE funding raised before the current round." },
];

/** Every sector the deal flow uses (Notion "Industry" options), in display order. */
export const ALL_SECTORS = [
  "AI/ML", "AI Infrastructure", "SaaS", "DevTools", "Cybersecurity", "FinTech AI", "LegalTech", "HealthTech",
  "Climate Tech", "AgTech", "FoodTech", "Deep Tech", "Robotics", "Transportation", "PropTech", "Web3", "Gaming", "Media",
] as const;

/** Used when a company has no sector, or a sector without a template. */
export const DEFAULT_KEYS = ["arr", "growth_mom", "customers", "gross_margin", "burn", "runway"];

const LIBRARY = new Map<string, MetricDef>([...CORE_METRICS, ...SECTOR_METRICS].map((m) => [m.key, m]));

export const libraryMetrics = (): MetricDef[] => [...LIBRARY.values()];
export const isCore = (key: string) => !!LIBRARY.get(key)?.path;

export function customKey(label: string) {
  const slug = label.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return `custom:${slug || "metric"}`;
}

/** Definition of a metric; custom ones are described by the first company entry that carries them. */
export function metricDef(key: string, from: Startup | Startup[] = []): MetricDef {
  const lib = LIBRARY.get(key);
  if (lib) return lib;
  for (const s of Array.isArray(from) ? from : [from]) {
    const m = s.keyMetrics.find((x) => x.key === key && x.label);
    if (m) return { key, label: m.label!, unit: m.unit ?? "#", higherIsBetter: m.higherIsBetter ?? null, definition: m.note || "Custom metric", custom: true };
  }
  return { key, label: key.replace(/^custom:/, "").replace(/-/g, " "), unit: "#", higherIsBetter: null, definition: "Custom metric", custom: true };
}

/** The metrics suggested for a set of sectors: each sector's list in order, without repeats. */
export function templateKeys(sectors: string[], max = 12): string[] {
  const keys: string[] = [];
  for (const sec of sectors) for (const k of SECTOR_KEYS[sec] ?? []) if (!keys.includes(k)) keys.push(k);
  for (const k of DEFAULT_KEYS) if (keys.length < 6 && !keys.includes(k)) keys.push(k);
  return keys.filter((k) => LIBRARY.has(k)).slice(0, max);
}

/** The list a company shows: its own, or its sectors' template until someone edits it. */
export function effectiveMetrics(s: Startup): KeyMetric[] {
  if (s.keyMetrics.length) return s.keyMetrics;
  return templateKeys(s.sectors).map((key) => ({ key, value: null, asOf: "", note: "" }));
}

export const usesTemplate = (s: Startup) => s.keyMetrics.length === 0;

export function metricValue(s: Startup, key: string): number | null {
  const def = LIBRARY.get(key);
  if (def?.path) {
    const v = getPath(s, def.path);
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  }
  const v = s.keyMetrics.find((m) => m.key === key)?.value;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Path used for the source tag of a metric value. */
export const metricProvPath = (key: string) => LIBRARY.get(key)?.path ?? `keyMetrics.${key}`;

/** Writes a metric value: core metrics into their dossier field, the others into the company's list. */
export function setMetricValue(s: Startup, key: string, value: number | null): Startup {
  const def = LIBRARY.get(key);
  let next = s;
  if (def?.path) next = setPath(next, def.path, value);
  const list = effectiveMetrics(next);
  const has = list.some((m) => m.key === key);
  const keyMetrics = has
    ? list.map((m) => (m.key === key ? { ...m, value: def?.path ? null : value } : m))
    : [...list, { key, value: def?.path ? null : value, asOf: "", note: "" }];
  return { ...next, keyMetrics };
}

export function fmtMetric(unit: MetricUnit, v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  switch (unit) {
    case "$": return money(v);
    case "%": return pct(v, Number.isInteger(v) ? 0 : 1);
    case "x": return `${Number.isInteger(v) ? v : v.toFixed(1)}x`;
    case "months": return `${Number.isInteger(v) ? v : v.toFixed(1)} mo`;
    case "days": return `${Math.round(v)} d`;
    default: return num(Number.isInteger(v) ? v : Math.round(v * 10) / 10);
  }
}

export const UNIT_LABEL: Record<MetricUnit, string> = { $: "USD", "%": "%", "#": "count", x: "ratio (x)", months: "months", days: "days" };

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Median of a metric across the other companies of a sector (the company itself excluded). */
export function sectorMedian(all: Startup[], sector: string, key: string, exceptId?: string) {
  const vals = all
    .filter((s) => s.id !== exceptId && s.sectors.includes(sector))
    .map((s) => metricValue(s, key))
    .filter((v): v is number => v != null);
  return { median: median(vals), n: vals.length };
}

/** Which of several values is best for this metric (by direction); null when direction is unknown. */
export function bestIndex(def: MetricDef, values: (number | null)[]): number | null {
  if (def.higherIsBetter == null) return null;
  let best: number | null = null;
  values.forEach((v, i) => {
    if (v == null) return;
    if (best == null || (def.higherIsBetter ? v > values[best]! : v < values[best]!)) best = i;
  });
  const present = values.filter((v) => v != null).length;
  return present >= 2 ? best : null;
}

/** Sectors that actually have companies, in the library order, then any others. */
export function sectorsInUse(all: Startup[]): string[] {
  const used = new Set(all.flatMap((s) => s.sectors));
  return [...ALL_SECTORS.filter((x) => used.has(x)), ...[...used].filter((x) => !(ALL_SECTORS as readonly string[]).includes(x)).sort()];
}
