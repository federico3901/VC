"use client";

import { useState } from "react";
import { selfMetric } from "@/lib/model";
import { money, num, pct } from "@/lib/format";
import type { CompetitorKpi, Startup } from "@/lib/types";
import { useDossier } from "./dossier";
import { MetricBars, MetricScatter } from "./metric-charts";

export function fmtKpi(k: CompetitorKpi, v: number | null | undefined) {
  if (v == null) return "—";
  return k.unit === "$" ? money(v) : k.unit === "%" ? pct(v, Number.isInteger(v) ? 0 : 1) : num(v);
}

/** Dossier fields a KPI can take the company's own value from. */
export const LINKABLE_FIELDS: { path: string; label: string }[] = [
  { path: "", label: "— none (type it in) —" },
  { path: "round.totalRaised", label: "Raised to date" },
  { path: "round.raising", label: "Round size" },
  { path: "round.preMoney", label: "Pre-money" },
  { path: "traction.arr", label: "ARR" },
  { path: "traction.customers", label: "Customers" },
  { path: "traction.growthMoM", label: "MoM growth %" },
  { path: "traction.nrr", label: "NRR %" },
  { path: "traction.grossMargin", label: "Gross margin %" },
  { path: "traction.burn", label: "Monthly burn" },
  { path: "employees", label: "Employees" },
];

interface Entity {
  name: string;
  self: boolean;
  value: (k: CompetitorKpi) => number | null;
}

function entities(s: Startup): Entity[] {
  return [
    { name: s.name, self: true, value: (k) => selfMetric(s, k) },
    ...s.competitors.map((c) => ({ name: c.name || "Unnamed", self: false, value: (k: CompetitorKpi) => c.metrics?.[k.id] ?? null })),
  ];
}

// ---------- view: chart builder ----------

export function CompetitorCharts({ s }: { s: Startup }) {
  const kpis = s.competitorKpis;
  const [mode, setMode] = useState<"bar" | "scatter">("bar");
  const [kpiId, setKpiId] = useState(kpis[0]?.id ?? "");
  const [xId, setXId] = useState(kpis[0]?.id ?? "");
  const [yId, setYId] = useState(kpis[1]?.id ?? kpis[0]?.id ?? "");
  const byId = (id: string) => kpis.find((k) => k.id === id) ?? kpis[0];

  if (!kpis.length || !s.competitors.length)
    return <div className="field-value empty">Add competitors and KPIs (Edit) to build comparison charts.</div>;

  const select = (value: string, onChange: (v: string) => void, label: string) => (
    <select className="select" style={{ width: "auto" }} value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      {kpis.map((k) => (
        <option key={k.id} value={k.id}>{k.label}</option>
      ))}
    </select>
  );

  return (
    <div>
      <div className="filters" style={{ marginBottom: 14 }}>
        <div className="seg" role="tablist" aria-label="Chart type">
          <button role="tab" aria-selected={mode === "bar"} className={mode === "bar" ? "on" : ""} onClick={() => setMode("bar")}>Bars</button>
          <button role="tab" aria-selected={mode === "scatter"} className={mode === "scatter" ? "on" : ""} onClick={() => setMode("scatter")}>Map (X vs Y)</button>
        </div>
        {mode === "bar" ? (
          <>
            <span className="eyebrow">KPI</span>
            {select(kpiId, setKpiId, "KPI")}
          </>
        ) : (
          <>
            <span className="eyebrow">X</span>
            {select(xId, setXId, "X axis KPI")}
            <span className="eyebrow">Y</span>
            {select(yId, setYId, "Y axis KPI")}
          </>
        )}
      </div>
      {mode === "bar" ? <KpiBars s={s} k={byId(kpiId)} /> : <KpiScatter s={s} x={byId(xId)} y={byId(yId)} />}
    </div>
  );
}

function KpiBars({ s, k }: { s: Startup; k: CompetitorKpi }) {
  const items = entities(s).map((e, i) => ({
    id: `${i}`,
    name: e.name,
    value: e.value(k),
    highlight: e.self,
    suffix: e.self ? "(this deal)" : undefined,
  }));
  return <MetricBars items={items} label={k.label} fmt={(v) => fmtKpi(k, v)} />;
}

function KpiScatter({ s, x, y }: { s: Startup; x: CompetitorKpi; y: CompetitorKpi }) {
  const items = entities(s).map((e, i) => ({ id: `${i}`, name: e.name, x: e.value(x), y: e.value(y), highlight: e.self }));
  return <MetricScatter items={items} xLabel={x.label} yLabel={y.label} fmtX={(v) => fmtKpi(x, v)} fmtY={(v) => fmtKpi(y, v)} />;
}

// ---------- edit: KPI definitions + values matrix ----------

export function CompetitorKpiEditor() {
  const { s, set } = useDossier();
  const kpis = s.competitorKpis;
  const numIn = (v: number | null | undefined, onChange: (v: number | null) => void, placeholder?: string) => (
    <input
      className="input"
      type="number"
      step="any"
      value={v == null ? "" : String(v)}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
    />
  );
  const updateKpi = (i: number, patch: Partial<CompetitorKpi>) =>
    set("competitorKpis", kpis.map((k, j) => (j === i ? { ...k, ...patch } : k)));

  return (
    <div className="stack-v" style={{ gap: 18, marginTop: 18 }}>
      <div>
        <div className="eyebrow" style={{ marginBottom: 6 }}>KPIs to compare</div>
        <div className="table-wrap">
          <table className="edit-table">
            <thead>
              <tr>
                <th className="eyebrow">Name</th>
                <th className="eyebrow" style={{ width: 90 }}>Unit</th>
                <th className="eyebrow" style={{ width: 230 }}>This deal&apos;s value comes from</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {kpis.map((k, i) => (
                <tr key={k.id}>
                  <td><input className="input" value={k.label} onChange={(e) => updateKpi(i, { label: e.target.value })} /></td>
                  <td>
                    <select className="select" value={k.unit} onChange={(e) => updateKpi(i, { unit: e.target.value as CompetitorKpi["unit"] })}>
                      <option value="$">$</option>
                      <option value="#">#</option>
                      <option value="%">%</option>
                    </select>
                  </td>
                  <td>
                    <select className="select" value={k.from ?? ""} onChange={(e) => updateKpi(i, { from: e.target.value || undefined })}>
                      {LINKABLE_FIELDS.map((f) => (
                        <option key={f.path} value={f.path}>{f.label}</option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <button className="btn ghost small danger" aria-label={`Remove ${k.label}`} onClick={() => set("competitorKpis", kpis.filter((_, j) => j !== i))}>✕</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          className="btn small"
          style={{ marginTop: 8 }}
          onClick={() => set("competitorKpis", [...kpis, { id: `k${Date.now().toString(36)}`, label: "New KPI", unit: "#" }])}
        >
          + Add KPI
        </button>
      </div>

      {kpis.length > 0 && (
        <div>
          <div className="eyebrow" style={{ marginBottom: 6 }}>Values</div>
          <div className="table-wrap">
            <table className="edit-table">
              <thead>
                <tr>
                  <th className="eyebrow">Company</th>
                  {kpis.map((k) => (
                    <th key={k.id} className="eyebrow">{k.label} ({k.unit})</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td style={{ fontWeight: 600, paddingTop: 10 }}>{s.name} <span className="muted" style={{ fontWeight: 400 }}>(this deal)</span></td>
                  {kpis.map((k) => {
                    const linked = selfMetric({ ...s, selfMetrics: {} }, k);
                    return (
                      <td key={k.id}>
                        {numIn(s.selfMetrics[k.id], (v) => set("selfMetrics", { ...s.selfMetrics, [k.id]: v }), linked != null ? `${linked} (from dossier)` : undefined)}
                      </td>
                    );
                  })}
                </tr>
                {s.competitors.map((c, i) => (
                  <tr key={i}>
                    <td style={{ paddingTop: 10 }}>{c.name || `Competitor ${i + 1}`}</td>
                    {kpis.map((k) => (
                      <td key={k.id}>
                        {numIn(c.metrics?.[k.id], (v) =>
                          set("competitors", s.competitors.map((x, j) => (j === i ? { ...x, metrics: { ...x.metrics, [k.id]: v } } : x))),
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            Leave this deal&apos;s cells empty to use the linked dossier field (shown in grey).
          </div>
        </div>
      )}
    </div>
  );
}
