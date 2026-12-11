"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useMemo } from "react";
import { StatusBadge } from "@/components/bits";
import { MetricBars, MetricScatter } from "@/components/metric-charts";
import { Info } from "@/components/key-metrics";
import { bestIndices, effectiveMetrics, fmtMetric, hasSector, metricDef, metricValue, sectorsInUse, templateKeys, UNIT_LABEL } from "@/lib/metrics";
import { useStore } from "@/lib/store";

const MAX_SUGGESTED = 8;

function CompareView() {
  const { startups, ready } = useStore();
  const params = useSearchParams();
  const router = useRouter();

  const sector = params.get("sector") ?? "";
  const ids = (params.get("ids") ?? "").split(",").filter(Boolean);
  const focus = params.get("focus") ?? "";
  const mode = params.get("mode") === "map" ? "map" : "bars";
  const showEmpty = params.get("empty") === "1";

  const update = (patch: Record<string, string | null>) => {
    const q = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) (v ? q.set(k, v) : q.delete(k));
    router.replace(`/compare?${q.toString()}`, { scroll: false });
  };

  const sectors = useMemo(() => sectorsInUse(startups), [startups]);
  const pool = useMemo(
    () => (sector ? startups.filter((s) => hasSector(s, sector)) : startups).slice().sort((a, b) => a.name.localeCompare(b.name)),
    [startups, sector],
  );
  const selected = ids.map((id) => startups.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => !!s);
  // A focus left over from a company that is no longer selected must not grey out everyone.
  const activeFocus = selected.some((s) => s.id === focus) ? focus : "";

  // Rows: the sector's suggested metrics first, then any other metric the selected companies track.
  const allKeys = useMemo(() => {
    const keys: string[] = sector ? templateKeys([sector], 40) : [];
    for (const s of selected) for (const m of effectiveMetrics(s)) if (!keys.includes(m.key)) keys.push(m.key);
    return keys;
  }, [sector, selected]);
  const withData = allKeys.filter((k) => selected.filter((s) => metricValue(s, k) != null).length > 0);
  const keys = showEmpty || !withData.length ? allKeys : withData;
  const chartable = allKeys.filter((k) => selected.filter((s) => metricValue(s, k) != null).length >= 1);

  const pick = (k: string | null, fallbackIndex: number) => (k && allKeys.includes(k) ? k : chartable[fallbackIndex] ?? chartable[0] ?? allKeys[0] ?? "");
  const barKey = pick(params.get("m"), 0);
  const xKey = pick(params.get("x"), 0);
  const yKey = pick(params.get("y"), 1);

  const toggle = (id: string) =>
    update({
      ids: (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]).join(",") || null,
      focus: ids.includes(id) && id === focus ? null : focus || null,
    });
  const setSector = (sec: string) => {
    // Keep the companies that are still in the chosen sector; start from the whole sector otherwise.
    const inSector = sec ? startups.filter((s) => hasSector(s, sec)) : startups;
    const kept = ids.filter((id) => inSector.some((s) => s.id === id));
    const next = kept.length ? kept : inSector.slice(0, MAX_SUGGESTED).map((s) => s.id);
    update({ sector: sec || null, ids: next.join(",") || null, focus: next.includes(focus) ? focus : null, m: null, x: null, y: null });
  };

  if (!ready) return <main className="page" />;

  const select = (value: string, key: string, label: string) => (
    <select className="select" style={{ width: "auto", maxWidth: 240 }} value={value} onChange={(e) => update({ [key]: e.target.value })} aria-label={label}>
      {allKeys.map((k) => (
        <option key={k} value={k}>{metricDef(k, selected).label}</option>
      ))}
    </select>
  );

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">Key metrics side by side</div>
          <h1 className="display">Compare companies</h1>
        </div>
      </div>

      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="row" style={{ gap: 10, marginBottom: 12 }}>
          <span className="eyebrow">Sector</span>
          <select className="select" style={{ width: "auto" }} value={sector} onChange={(e) => setSector(e.target.value)} aria-label="Sector">
            <option value="">All sectors</option>
            {sectors.map((x) => (
              <option key={x} value={x}>
                {x} ({startups.filter((s) => hasSector(s, x)).length})
              </option>
            ))}
          </select>
          <span className="muted" style={{ fontSize: 12.5 }}>
            {selected.length} selected
          </span>
          <div style={{ marginLeft: "auto" }} className="row">
            <button className="btn ghost small" onClick={() => update({ ids: pool.map((s) => s.id).join(",") || null })}>
              Select all{sector ? ` in ${sector}` : ""} ({pool.length})
            </button>
            <button className="btn ghost small" onClick={() => update({ ids: null })} disabled={!ids.length}>Clear</button>
          </div>
        </div>
        <div className="cmp-picker" role="group" aria-label="Companies to compare">
          {pool.map((s) => (
            <button key={s.id} className={`cmp-pick ${ids.includes(s.id) ? "on" : ""}`} aria-pressed={ids.includes(s.id)} onClick={() => toggle(s.id)}>
              {ids.includes(s.id) ? "✓ " : ""}
              {s.name}
            </button>
          ))}
          {!pool.length && <span className="muted">No companies in this sector yet.</span>}
        </div>
      </section>

      {selected.length < 2 ? (
        <section className="panel empty-state">
          Pick at least two companies to compare their key metrics.
        </section>
      ) : (
        <>
          <section className="panel" style={{ marginBottom: 14 }}>
            <div className="panel-head">
              <h2 className="panel-title">Key metrics</h2>
              <label className="row" style={{ gap: 6, fontSize: 12.5 }}>
                <input type="checkbox" checked={showEmpty} onChange={(e) => update({ empty: e.target.checked ? "1" : null })} />
                Show metrics nobody reports yet
              </label>
            </div>
            <div className="table-wrap">
              <table className="cmp-table">
                <thead>
                  <tr>
                    <th>Metric</th>
                    {selected.map((s) => (
                      <th key={s.id}>
                        <Link href={`/companies/${s.id}#keymetrics`} style={{ color: s.id === activeFocus ? "var(--signal)" : undefined }}>{s.name}</Link>
                        <div style={{ fontWeight: 400, marginTop: 2 }}><StatusBadge status={s.status} /></div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => {
                    const def = metricDef(k, selected);
                    const vals = selected.map((s) => metricValue(s, k));
                    const best = bestIndices(def, vals);
                    return (
                      <tr key={k}>
                        <td>
                          {def.label} <Info def={def} /> <span className="cmp-unit">{UNIT_LABEL[def.unit]}{def.higherIsBetter == null ? "" : def.higherIsBetter ? " · ↑ better" : " · ↓ better"}</span>
                        </td>
                        {vals.map((v, i) => (
                          <td key={selected[i].id} className={v == null ? "missing" : best.has(i) ? "best" : ""}>
                            {best.has(i) && "▲ "}
                            {fmtMetric(def.unit, v)}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                  <tr>
                    <td className="muted">Metrics reported</td>
                    {selected.map((s) => (
                      <td key={s.id} className="muted">
                        {keys.filter((k) => metricValue(s, k) != null).length} / {keys.length}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="faint" style={{ fontSize: 11.5, marginTop: 8 }}>
              ▲ best value (ties included) for metrics where higher or lower is clearly better. Tap or hover ⓘ for a metric's definition.
            </div>
          </section>

          <section className="panel">
            <div className="filters" style={{ marginBottom: 14 }}>
              <div className="seg" role="tablist" aria-label="Chart type">
                <button role="tab" aria-selected={mode === "bars"} className={mode === "bars" ? "on" : ""} onClick={() => update({ mode: null })}>Bars</button>
                <button role="tab" aria-selected={mode === "map"} className={mode === "map" ? "on" : ""} onClick={() => update({ mode: "map" })}>Map (X vs Y)</button>
              </div>
              {mode === "bars" ? (
                <>
                  <span className="eyebrow">Metric</span>
                  {select(barKey, "m", "Metric")}
                </>
              ) : (
                <>
                  <span className="eyebrow">X</span>
                  {select(xKey, "x", "X axis metric")}
                  <span className="eyebrow">Y</span>
                  {select(yKey, "y", "Y axis metric")}
                </>
              )}
            </div>
            {mode === "bars"
              ? (() => {
                  const def = metricDef(barKey, selected);
                  return (
                    <MetricBars
                      items={selected.map((s) => ({ id: s.id, name: s.name, value: metricValue(s, barKey), highlight: !activeFocus || s.id === activeFocus }))}
                      label={def.label}
                      fmt={(v) => fmtMetric(def.unit, v)}
                      higherIsBetter={def.higherIsBetter}
                    />
                  );
                })()
              : (() => {
                  const dx = metricDef(xKey, selected);
                  const dy = metricDef(yKey, selected);
                  return (
                    <MetricScatter
                      items={selected.map((s) => ({ id: s.id, name: s.name, x: metricValue(s, xKey), y: metricValue(s, yKey), highlight: !activeFocus || s.id === activeFocus }))}
                      xLabel={dx.label}
                      yLabel={dy.label}
                      fmtX={(v) => fmtMetric(dx.unit, v)}
                      fmtY={(v) => fmtMetric(dy.unit, v)}
                    />
                  );
                })()}
          </section>
        </>
      )}
    </main>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<main className="page" />}>
      <CompareView />
    </Suspense>
  );
}
