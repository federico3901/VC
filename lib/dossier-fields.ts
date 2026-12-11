// The dossier fields an AI connection may write, with their type, and a sanity check of a whole
// dossier. Writes go through this allowlist only: unknown paths (or tricks like "__proto__.x")
// are refused, and values are checked before anything is saved, so a bad value can never break
// the app's pages.
import { ALL_SECTORS, canonicalSector } from "./metrics";
import { CHANNELS } from "./process";
import { DEAL_STATUSES, STAGES, type Startup } from "./types";

export type FieldType = "text" | "longtext" | "number" | "date" | "url" | "enum" | "tags" | "lines";
export interface FieldSpec {
  type: FieldType;
  label: string;
  options?: readonly string[];
}

const T = (label: string): FieldSpec => ({ type: "text", label });
const L = (label: string): FieldSpec => ({ type: "longtext", label });
const N = (label: string): FieldSpec => ({ type: "number", label });

export const WRITABLE: Record<string, FieldSpec> = {
  name: T("Company name"),
  tagline: T("Tagline"),
  website: { type: "url", label: "Website" },
  hq: T("HQ"),
  founded: T("Founded (year or date)"),
  employees: N("Employees"),
  businessModel: L("Business model"),
  owner: T("Deal owner"),
  referral: T("Referral / source"),
  lastContact: { type: "date", label: "Last contact (YYYY-MM-DD)" },
  stage: { type: "enum", label: "Stage", options: ["", ...STAGES] },
  sectors: { type: "tags", label: "Sectors", options: ALL_SECTORS },
  "description.oneLiner": L("One-liner"),
  "description.problem": L("Problem"),
  "description.solution": L("Solution"),
  "description.whyNow": L("Why now"),
  "description.customer": L("Target customer"),
  "market.tam": N("TAM (USD)"),
  "market.sam": N("SAM (USD)"),
  "market.som": N("SOM (USD)"),
  "market.methodology": L("Market sizing methodology"),
  "market.geography": T("Geography"),
  "market.trends": L("Market trends"),
  "traction.arr": N("ARR (USD)"),
  "traction.growthMoM": N("MoM revenue growth (%)"),
  "traction.customers": N("Paying customers"),
  "traction.nrr": N("Net revenue retention (%)"),
  "traction.grossMargin": N("Gross margin (%)"),
  "traction.burn": N("Net monthly burn (USD)"),
  "traction.runwayMonths": N("Runway (months)"),
  "traction.pipeline": L("Pipeline"),
  "traction.notes": L("Traction notes"),
  "round.instrument": T("Instrument (e.g. SAFE, priced)"),
  "round.raising": N("Round size (USD)"),
  "round.preMoney": N("Pre-money valuation / cap (USD)"),
  "round.committed": N("Committed so far (USD)"),
  "round.lead": T("Lead investor"),
  "round.targetClose": T("Target close"),
  "round.totalRaised": N("Total raised to date (USD)"),
  "round.ourTicket": N("Our ticket (USD)"),
  "round.notes": L("Round notes"),
  "thesis.strengths": { type: "lines", label: "Strengths" },
  "thesis.risks": { type: "lines", label: "Risks" },
  "thesis.openQuestions": { type: "lines", label: "Open questions" },
  "thesis.recommendation": L("Recommendation"),
  "process.channel": { type: "enum", label: "Intake channel", options: ["", ...CHANNELS] },
  "process.priority": { type: "enum", label: "Deep-dive outcome", options: ["", "Priority", "On hold"] },
  "process.notifiedAt": { type: "date", label: "Date the company was told the decision" },
};

export const PRODUCT_FIELDS = ["name", "summary", "maturity", "pricing", "technology", "moat", "roadmap"] as const;
const PRODUCT_PATH = /^products\.(0|[1-9]\d?)\.(name|summary|maturity|pricing|technology|moat|roadmap)$/;

/** The spec for a writable path, or null. Products: "products.<index>.<field>". */
export function fieldSpec(path: string): FieldSpec | null {
  if (Object.prototype.hasOwnProperty.call(WRITABLE, path)) return WRITABLE[path];
  const m = path.match(PRODUCT_PATH);
  return m ? L(`Product ${Number(m[1]) + 1}: ${m[2]}`) : null;
}

const MAX_TEXT = 300, MAX_LONG = 20_000;

/** Checks and normalizes a value for a field; returns { value } or { error }. */
export function coerceField(path: string, value: unknown): { value: unknown } | { error: string } {
  const spec = fieldSpec(path);
  if (!spec) return { error: `"${path}" is not a field that can be written.` };
  switch (spec.type) {
    case "text":
    case "longtext": {
      if (value == null) return { value: "" };
      if (typeof value !== "string") return { error: `${spec.label} must be text.` };
      const max = spec.type === "text" ? MAX_TEXT : MAX_LONG;
      if (value.length > max) return { error: `${spec.label} is too long (max ${max} characters).` };
      return { value: spec.type === "text" ? value.trim() : value.trim() };
    }
    case "number":
      if (value == null) return { value: null };
      if (typeof value !== "number" || !Number.isFinite(value)) return { error: `${spec.label} must be a number (or null to clear it).` };
      return { value };
    case "date":
      if (value == null || value === "") return { value: "" };
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))
        return { error: `${spec.label} must be a date like 2026-03-31.` };
      return { value };
    case "url":
      if (value == null || value === "") return { value: "" };
      if (typeof value !== "string" || value.length > 500 || !/^https?:\/\/[^\s]+$/i.test(value.trim()))
        return { error: `${spec.label} must be a web address starting with http(s)://.` };
      return { value: value.trim() };
    case "enum":
      if (value == null) value = "";
      if (typeof value !== "string" || !spec.options!.includes(value))
        return { error: `${spec.label} must be one of: ${spec.options!.filter(Boolean).join(", ")}${spec.options!.includes("") ? " (or empty)" : ""}.` };
      return { value };
    case "tags": {
      if (!Array.isArray(value) || value.length > 20 || !value.every((x) => typeof x === "string" && x.trim() && x.length <= 60))
        return { error: `${spec.label} must be a list of short names.` };
      return { value: [...new Set(value.map((x) => canonicalSector(x as string)))] };
    }
    case "lines": {
      if (!Array.isArray(value) || value.length > 100 || !value.every((x) => typeof x === "string" && x.length <= 2000))
        return { error: `${spec.label} must be a list of text items.` };
      return { value: value.map((x) => (x as string).trim()).filter(Boolean) };
    }
  }
}

const isStr = (v: unknown) => typeof v === "string";
const isNum = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));
const HISTORY_STAGES = ["intake", "screening", "deepdive", "dd", "ic", "final"];

/** Structural check of a whole dossier before it is saved by an AI connection. Returns problems. */
export function dossierProblems(s: Startup): string[] {
  const p: string[] = [];
  if (!isStr(s.id) || !/^[a-z0-9-]{1,120}$/i.test(s.id)) p.push("invalid id");
  if (!isStr(s.name) || !s.name.trim()) p.push("name is required");
  if (!DEAL_STATUSES.includes(s.status)) p.push(`invalid status "${s.status}"`);
  if (s.stage !== "" && !STAGES.includes(s.stage)) p.push(`invalid stage "${s.stage}"`);
  if (!Array.isArray(s.sectors) || !s.sectors.every(isStr)) p.push("sectors must be a list of names");
  if (!isNum(s.employees)) p.push("employees must be a number");
  for (const k of ["arr", "growthMoM", "customers", "nrr", "grossMargin", "burn", "runwayMonths"] as const)
    if (!isNum(s.traction[k])) p.push(`traction.${k} must be a number`);
  for (const k of ["raising", "preMoney", "committed", "totalRaised", "ourTicket"] as const)
    if (!isNum(s.round[k])) p.push(`round.${k} must be a number`);
  for (const k of ["tam", "sam", "som"] as const) if (!isNum(s.market[k])) p.push(`market.${k} must be a number`);
  for (const k of ["strengths", "risks", "openQuestions"] as const)
    if (!Array.isArray(s.thesis[k]) || !s.thesis[k].every(isStr)) p.push(`thesis.${k} must be a list of text`);
  if (!Array.isArray(s.process.history) || !s.process.history.every((h) => h && HISTORY_STAGES.includes(h.stage) && isStr(h.date)))
    p.push("process.history is malformed");
  if (!Array.isArray(s.keyMetrics) || !s.keyMetrics.every((m) => m && isStr(m.key) && isNum(m.value)))
    p.push("keyMetrics is malformed");
  if (!Array.isArray(s.notes) || !s.notes.every((n) => n && isStr(n.id) && isStr(n.title) && isStr(n.body) && isStr(n.date)))
    p.push("notes are malformed");
  if (!Array.isArray(s.products) || !s.products.every((x) => x && PRODUCT_FIELDS.every((f) => isStr(x[f])))) p.push("products are malformed");
  if (JSON.stringify(s).length > 900_000) p.push("dossier is too large");
  return p;
}
