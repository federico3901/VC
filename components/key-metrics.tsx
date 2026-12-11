"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  canonicalSector, customKey, effectiveMetrics, hasSector, fmtMetric, isCore, libraryMetrics, metricDef, metricProvPath, metricValue,
  sectorMedian, setMetricValue, templateKeys, UNIT_LABEL, usesTemplate, type MetricDef,
} from "@/lib/metrics";
import { SECTOR_KEYS } from "@/lib/metric-library";
import { date } from "@/lib/format";
import { useStore } from "@/lib/store";
import type { KeyMetric, MetricUnit, Startup } from "@/lib/types";
import { ProvTag } from "./bits";
import { useDossier, useEditing } from "./dossier";

const manual = () => ({ source: "manual" as const, confidence: "confirmed" as const, at: new Date().toISOString() });

/** Filled / total of the metrics a company shows (for the sidebar). */
export function keyMetricsProgress(s: Startup) {
  const list = effectiveMetrics(s);
  return { total: list.length, filled: list.filter((m) => metricValue(s, m.key) != null).length };
}

/** Definition of a metric: hover on desktop, tap or keyboard everywhere. Positioned against the
 *  window so it is never clipped by a scrolling table. */
export function Info({ def }: { def: MetricDef }) {
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const show = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const width = Math.min(280, window.innerWidth - 24);
    const below = window.innerHeight - r.bottom - 18;
    const above = r.top - 18;
    // Open downwards when there is room, otherwise upwards; never past the edges of the window.
    const down = below >= 220 || below >= above;
    const maxHeight = Math.min(320, Math.max(120, down ? below : above));
    const top = down ? r.bottom + 6 : Math.max(12, r.top - 6 - maxHeight);
    setPos({ top, left: Math.max(12, Math.min(r.right - width, window.innerWidth - width - 12)), maxHeight });
  };
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [pos]);
  return (
    <span className="km-info-wrap">
      <button
        type="button"
        className="km-info"
        aria-label={`About ${def.label}`}
        aria-expanded={!!pos}
        onClick={(e) => (pos ? setPos(null) : show(e.currentTarget))}
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={() => setPos(null)}
        onBlur={() => setPos(null)}
      >
        i
      </button>
      {pos && (
        <span className="km-pop" role="tooltip" style={{ top: pos.top, left: pos.left, maxHeight: pos.maxHeight }}>
          <strong>{def.label}</strong>
          <span>{def.definition}</span>
          {def.whyItMatters && <span className="muted">{def.whyItMatters}</span>}
          {def.benchmark && <span className="muted">Indicative benchmark: {def.benchmark}</span>}
        </span>
      )}
    </span>
  );
}

export function KeyMetricsBody() {
  const { s } = useDossier();
  const editing = useEditing();
  const { startups } = useStore();
  const list = effectiveMetrics(s);
  const primary = s.sectors[0] ? canonicalSector(s.sectors[0]) : undefined;

  if (editing) return <KeyMetricsEditor list={list} />;

  if (!list.length)
    return <div className="field-value empty">No key metrics yet — click Edit to add some.</div>;

  return (
    <>
      {usesTemplate(s) && (
        <div className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>
          {s.sectors.some((x) => SECTOR_KEYS[canonicalSector(x)])
            ? `Suggested metrics for ${s.sectors.map(canonicalSector).filter((x) => SECTOR_KEYS[x]).join(" · ")}.`
            : "General metrics: add a sector in Overview to get sector-specific ones."}{" "}
          Click Edit to fill values, add or remove metrics.
        </div>
      )}
      <div className="km-grid">
        {list.map((m) => {
          const def = metricDef(m.key, s);
          const v = metricValue(s, m.key);
          const med = primary ? sectorMedian(startups, primary, m.key, s.id) : { median: null, n: 0 };
          const better =
            v != null && med.median != null && def.higherIsBetter != null && v !== med.median
              ? (v > med.median) === def.higherIsBetter
              : null;
          return (
            <div key={m.key} className="km-tile">
              <div className="km-head">
                <span className="eyebrow">{def.label}</span>
                <Info def={def} />
              </div>
              <div className={`km-value ${v == null ? "empty" : ""}`}>{v == null ? "—" : fmtMetric(def.unit, v)}</div>
              <div className="km-meta">
                {m.asOf && <span>{date(m.asOf)}</span>}
                <ProvTag p={s.provenance[metricProvPath(m.key)]} />
                {def.custom && <span className="tag" style={{ color: "var(--mute)" }}>Custom</span>}
              </div>
              {med.median != null && (
                <div className="km-bench" title={`Median of the other ${primary} companies in Topline Intake that report it`}>
                  {better != null && (
                    <span style={{ color: better ? "var(--ok)" : "var(--serious)" }}>{better ? "▲" : "▼"} </span>
                  )}
                  {primary} median {fmtMetric(def.unit, med.median)} <span className="faint">({med.n})</span>
                </div>
              )}
              {m.note && <div className="km-note">{m.note}</div>}
            </div>
          );
        })}
      </div>
      <div className="row" style={{ marginTop: 14, justifyContent: "flex-end" }}>
        <Link
          className="btn small"
          href={`/compare?${new URLSearchParams({
            ...(primary ? { sector: primary } : {}),
            ids: [s.id, ...startups.filter((x) => x.id !== s.id && primary && hasSector(x, primary)).slice(0, 5).map((x) => x.id)].join(","),
            focus: s.id,
          }).toString()}`}
        >
          Compare with other companies →
        </Link>
      </div>
    </>
  );
}

function KeyMetricsEditor({ list }: { list: KeyMetric[] }) {
  const { s, replace } = useDossier();
  const { startups } = useStore();
  const [adding, setAdding] = useState("");
  const [custom, setCustom] = useState<{ label: string; unit: MetricUnit; dir: "up" | "down" | "none" }>({ label: "", unit: "#", dir: "up" });

  const present = new Set(list.map((m) => m.key));
  const suggested = templateKeys(s.sectors, 40).filter((k) => !present.has(k));
  const others = libraryMetrics()
    .filter((d) => !present.has(d.key) && !suggested.includes(d.key))
    .sort((a, b) => Number(!!b.path) - Number(!!a.path) || a.label.localeCompare(b.label));

  // Every structural change materialises the list, so the template becomes the company's own.
  const writeList = (fn: (l: KeyMetric[]) => KeyMetric[]) =>
    replace((cur) => ({ ...cur, keyMetrics: fn(effectiveMetrics(cur)), keyMetricsEdited: true }));
  const setValue = (key: string, v: number | null) =>
    replace((cur) => {
      const next = setMetricValue(cur, key, v);
      return { ...next, provenance: { ...next.provenance, [metricProvPath(key)]: manual() } };
    });
  const setField = (key: string, patch: Partial<KeyMetric>) => writeList((l) => l.map((m) => (m.key === key ? { ...m, ...patch } : m)));
  const move = (i: number, d: -1 | 1) =>
    writeList((l) => {
      const c = [...l];
      const j = i + d;
      if (j < 0 || j >= c.length) return c;
      [c[i], c[j]] = [c[j], c[i]];
      return c;
    });
  const add = (key: string) => {
    if (!key || present.has(key)) return;
    writeList((l) => [...l, { key, value: null, asOf: "", note: "" }]);
    setAdding("");
  };
  const addCustom = () => {
    const label = custom.label.trim();
    if (!label) return;
    const key = customKey(label);
    if (present.has(key)) return;
    writeList((l) => [
      ...l,
      { key, label, unit: custom.unit, higherIsBetter: custom.dir === "none" ? null : custom.dir === "up", value: null, asOf: "", note: "" },
    ]);
    setCustom({ label: "", unit: "#", dir: "up" });
    setAdding("");
  };

  return (
    <div className="stack-v" style={{ gap: 14 }}>
      <div className="table-wrap">
        <table className="edit-table km-edit">
          <thead>
            <tr>
              <th className="eyebrow">Metric</th>
              <th className="eyebrow" style={{ width: 150 }}>Value</th>
              <th className="eyebrow" style={{ width: 150 }}>As of</th>
              <th className="eyebrow">Note</th>
              <th style={{ width: 80 }} />
            </tr>
          </thead>
          <tbody>
            {list.map((m, i) => {
              const def = metricDef(m.key, s);
              const v = metricValue(s, m.key);
              return (
                <tr key={m.key}>
                  <td style={{ paddingTop: 10 }}>
                    <div style={{ fontWeight: 500 }}>
                      {def.label} <Info def={def} />
                    </div>
                    <div className="faint" style={{ fontSize: 11.5 }}>
                      {UNIT_LABEL[def.unit]}
                      {isCore(m.key) && " · same value as in Traction / Overview"}
                      {def.custom && " · custom"}
                    </div>
                  </td>
                  <td>
                    <input
                      className="input"
                      type="number"
                      step="any"
                      aria-label={`${def.label} value`}
                      // A number (not a string) lets React keep "1.0", "-0" or "2.50" exactly as typed.
                      value={v ?? ""}
                      onChange={(e) => setValue(m.key, e.target.value === "" || !Number.isFinite(e.target.valueAsNumber) ? null : e.target.valueAsNumber)}
                    />
                  </td>
                  <td>
                    <input className="input" type="month" aria-label={`${def.label} as of`} value={m.asOf} onChange={(e) => setField(m.key, { asOf: e.target.value })} />
                  </td>
                  <td>
                    <input className="input" aria-label={`${def.label} note`} value={m.note} onChange={(e) => setField(m.key, { note: e.target.value })} />
                  </td>
                  <td>
                    <div className="row" style={{ flexWrap: "nowrap", gap: 2 }}>
                      <button className="btn ghost small" disabled={i === 0} aria-label="Move up" onClick={() => move(i, -1)}>↑</button>
                      <button
                        className="btn ghost small danger"
                        aria-label={`Remove ${def.label}`}
                        onClick={() => writeList((l) => l.filter((x) => x.key !== m.key))}
                      >
                        ✕
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="row" style={{ gap: 8 }}>
        <select className="select" style={{ width: "auto", minWidth: 260 }} value={adding} onChange={(e) => (e.target.value === "__custom" ? setAdding("__custom") : add(e.target.value))} aria-label="Add a metric">
          <option value="">+ Add a metric…</option>
          {suggested.length > 0 && (
            <optgroup label={`Suggested for ${s.sectors.join(", ") || "this company"}`}>
              {suggested.map((k) => (
                <option key={k} value={k}>{metricDef(k).label}</option>
              ))}
            </optgroup>
          )}
          <optgroup label="All metrics">
            {others.map((d) => (
              <option key={d.key} value={d.key}>{d.label}{d.path ? " (core)" : ""}</option>
            ))}
          </optgroup>
          <option value="__custom">Custom metric…</option>
        </select>
        {!usesTemplate(s) && (
          <button
            className="btn ghost small"
            onClick={() => {
              const keys = templateKeys(s.sectors);
              const dropped = list.filter((m) => !keys.includes(m.key) && (metricValue(s, m.key) != null || m.asOf || m.note));
              const msg = dropped.length
                ? `Replace this list with the suggested metrics? These metrics are not suggested and will be removed with their values, dates and notes: ${dropped
                    .map((m) => metricDef(m.key, s).label)
                    .join(", ")}. Values of suggested metrics are kept.`
                : "Replace this list with the suggested metrics for the company's sectors? Values of suggested metrics are kept.";
              if (!confirm(msg)) return;
              replace((cur) => {
                const keep = new Map(effectiveMetrics(cur).map((m) => [m.key, m]));
                const next = keys.map((k) => keep.get(k) ?? { key: k, value: null, asOf: "", note: "" });
                const provenance = { ...cur.provenance };
                for (const m of cur.keyMetrics) if (!keys.includes(m.key)) delete provenance[`keyMetrics.${m.key}`];
                const hasData = next.some((m) => m.value != null || m.asOf || m.note);
                return { ...cur, keyMetrics: hasData ? next : [], keyMetricsEdited: hasData, provenance };
              });
            }}
          >
            Reset to sector suggestions
          </button>
        )}
      </div>

      {adding === "__custom" && (
        <div className="card row" style={{ gap: 8 }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: 180 }}
            placeholder="Metric name, e.g. Pilot-to-paid conversion"
            value={custom.label}
            autoFocus
            onChange={(e) => {
              // Same name as another company's custom metric: reuse its unit and direction so they stay comparable.
              const other = metricDef(customKey(e.target.value), startups);
              setCustom(
                other.label && e.target.value.trim() && startups.some((x) => x.keyMetrics.some((m) => m.key === customKey(e.target.value) && m.label))
                  ? { label: e.target.value, unit: other.unit, dir: other.higherIsBetter == null ? "none" : other.higherIsBetter ? "up" : "down" }
                  : { ...custom, label: e.target.value },
              );
            }}
          />
          <select className="select" style={{ width: "auto" }} value={custom.unit} onChange={(e) => setCustom({ ...custom, unit: e.target.value as MetricUnit })} aria-label="Unit">
            {(Object.keys(UNIT_LABEL) as MetricUnit[]).map((u) => (
              <option key={u} value={u}>{UNIT_LABEL[u]}</option>
            ))}
          </select>
          <select className="select" style={{ width: "auto" }} value={custom.dir} onChange={(e) => setCustom({ ...custom, dir: e.target.value as "up" | "down" | "none" })} aria-label="Direction">
            <option value="up">Higher is better</option>
            <option value="down">Lower is better</option>
            <option value="none">Neutral</option>
          </select>
          <button className="btn primary small" onClick={addCustom} disabled={!custom.label.trim() || present.has(customKey(custom.label))}>Add</button>
          <button className="btn ghost small" onClick={() => setAdding("")}>Cancel</button>
          <div className="faint" style={{ width: "100%", fontSize: 11.5 }}>
            Custom metrics with the same name are compared across companies.
          </div>
        </div>
      )}
    </div>
  );
}
