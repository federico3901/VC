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

// Core definitions always win: a sector entry reusing a core key must never detach it from its
// dossier field. Library keys are stable IDs (stored in saved dossiers) and must never be renamed.
const CORE = new Map(CORE_METRICS.map((m) => [m.key, m]));
const LIBRARY = new Map<string, MetricDef>(CORE);
for (const m of SECTOR_METRICS) {
  const core = CORE.get(m.key);
  LIBRARY.set(m.key, core ? { ...m, ...core, whyItMatters: core.whyItMatters ?? m.whyItMatters, benchmark: core.benchmark ?? m.benchmark } : m);
}
if (process.env.NODE_ENV !== "production") {
  for (const m of SECTOR_METRICS)
    if (CORE.has(m.key) || m.key.startsWith("custom:")) console.error(`metric-library: key ${m.key} collides with a core/custom key`);
  for (const [sec, ks] of Object.entries(SECTOR_KEYS))
    for (const k of ks) if (!LIBRARY.has(k)) console.error(`metric-library: ${sec} lists unknown key ${k}`);
}

export const libraryMetrics = (): MetricDef[] => [...LIBRARY.values()];
export const isCore = (key: string) => !!LIBRARY.get(key)?.path;

export function customKey(label: string) {
  const base = label.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const slug = base.replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  if (slug) return `custom:${slug}`;
  // Labels without Latin letters or digits (e.g. "€/€") still get a distinct, stable key.
  let h = 0;
  for (const c of label.trim()) h = (h * 31 + c.codePointAt(0)!) >>> 0;
  return `custom:m${h.toString(36)}`;
}

/** Definition of a metric; custom ones are described by the first company entry that carries them. */
export function metricDef(key: string, from: Startup | Startup[] = []): MetricDef {
  const lib = LIBRARY.get(key);
  if (lib) return lib;
  const entries = (Array.isArray(from) ? from : [from])
    .map((s) => s.keyMetrics.find((x) => x.key === key && x.label))
    .filter((m): m is NonNullable<typeof m> => !!m);
  if (entries.length) {
    const m = entries[0];
    const def: MetricDef = { key, label: m.label!, unit: m.unit ?? "#", higherIsBetter: m.higherIsBetter ?? null, definition: m.note || "Custom metric", custom: true };
    const conflict = entries.some((e) => (e.unit ?? "#") !== def.unit || (e.higherIsBetter ?? null) !== def.higherIsBetter);
    return conflict
      ? { ...def, unit: "#", higherIsBetter: null, definition: "Companies define this custom metric differently (unit or direction), so values are shown unformatted and no best value is marked." }
      : def;
  }
  return { key, label: key.replace(/^custom:/, "").replace(/-/g, " "), unit: "#", higherIsBetter: null, definition: "Custom metric", custom: true };
}

const normSector = (x: string) => x.toLowerCase().replace(/[\s_\-/]+/g, "");
/** Sectors are free-text tags: "saas" or "Fintech AI" map onto the library's spelling. */
export const canonicalSector = (x: string) => ALL_SECTORS.find((c) => normSector(c) === normSector(x)) ?? x.trim();
export const hasSector = (s: Startup, sector: string) => s.sectors.some((x) => canonicalSector(x) === sector);

/** The metrics suggested for a set of sectors: their lists merged by rank, so every sector is represented. */
export function templateKeys(sectors: string[], max = sectors.length > 1 ? 14 : 12): string[] {
  const lists = sectors.map((sec) => (SECTOR_KEYS[canonicalSector(sec)] ?? []).filter((k) => LIBRARY.has(k)));
  const keys: string[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) for (const l of lists) if (l[i] && !keys.includes(l[i])) keys.push(l[i]);
  for (const k of DEFAULT_KEYS) if (keys.length < 6 && !keys.includes(k)) keys.push(k);
  return keys.slice(0, max);
}

/** The list a company shows: its own, or its sectors' template until someone edits it. */
export const usesTemplate = (s: Startup) => !s.keyMetricsEdited && s.keyMetrics.length === 0;

export function effectiveMetrics(s: Startup): KeyMetric[] {
  if (!usesTemplate(s)) return s.keyMetrics;
  return templateKeys(s.sectors).map((key) => ({ key, value: null, asOf: "", note: "" }));
}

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

/** Writes a metric value: core metrics into their dossier field, the others into the company's list.
 *  Editing a core value that is already shown leaves the list (and so the sector template) as it is. */
export function setMetricValue(s: Startup, key: string, value: number | null): Startup {
  const def = LIBRARY.get(key);
  if (def?.path) {
    const next = setPath(s, def.path, value);
    const list = effectiveMetrics(next);
    return list.some((m) => m.key === key)
      ? next
      : { ...next, keyMetrics: [...list, { key, value: null, asOf: "", note: "" }], keyMetricsEdited: true };
  }
  const list = effectiveMetrics(s);
  const keyMetrics = list.some((m) => m.key === key)
    ? list.map((m) => (m.key === key ? { ...m, value } : m))
    : [...list, { key, value, asOf: "", note: "" }];
  return { ...s, keyMetrics, keyMetricsEdited: true };
}

export function fmtMetric(unit: MetricUnit, v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  switch (unit) {
    case "$": return money(Math.abs(v) < 1000 ? Math.round(v * 100) / 100 : v);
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
    .filter((s) => s.id !== exceptId && hasSector(s, sector))
    .map((s) => metricValue(s, key))
    .filter((v): v is number => v != null);
  return { median: median(vals), n: vals.length };
}

/** Which of several values are best for this metric (ties included); empty when direction is unknown,
 *  fewer than two values exist, or all values are equal. */
export function bestIndices(def: MetricDef, values: (number | null)[]): Set<number> {
  const present = values.filter((v): v is number => v != null);
  if (def.higherIsBetter == null || present.length < 2) return new Set();
  const best = def.higherIsBetter ? Math.max(...present) : Math.min(...present);
  if (present.every((v) => v === best)) return new Set();
  return new Set(values.flatMap((v, i) => (v === best ? [i] : [])));
}

/** Sectors that actually have companies (canonical spelling), in the library order, then any others. */
export function sectorsInUse(all: Startup[]): string[] {
  const used = new Set(all.flatMap((s) => s.sectors.map(canonicalSector)));
  return [...ALL_SECTORS.filter((x) => used.has(x)), ...[...used].filter((x) => !(ALL_SECTORS as readonly string[]).includes(x)).sort()];
}
