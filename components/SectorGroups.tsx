"use client";

import Link from "next/link";
import { useEffect } from "react";
import { bestIndices, fmtMetric, hasSector, metricDef, metricValue, sectorsInUse, templateKeys } from "@/lib/metrics";
import type { Startup } from "@/lib/types";
import { Monogram, StatusBadge } from "./bits";
import { Info } from "./key-metrics";

const COLUMNS = 4;

/** Companies grouped by sector, each group with the sector's first key metrics side by side. */
export function SectorGroups({ startups }: { startups: Startup[] }) {
  // Groups render after the data loads, so jump to a #sector anchor (from the dashboard) once they exist.
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id) document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, []);
  const sectors = sectorsInUse(startups);
  const noSector = startups.filter((s) => !s.sectors.length);
  const groups: { sector: string; list: Startup[] }[] = [
    ...sectors.map((sector) => ({ sector, list: startups.filter((s) => hasSector(s, sector)) })),
    ...(noSector.length ? [{ sector: "", list: noSector }] : []),
  ];

  if (!groups.length) return <div className="panel empty-state">No companies yet.</div>;

  return (
    <div>
      <p className="muted" style={{ margin: "0 0 12px", fontSize: 12.5 }}>
        A company with more than one sector appears in each of them. Columns show the first key metrics suggested for the sector; ▲ marks the best value (ties included).
      </p>
      {groups.map(({ sector, list }) => {
        const keys = sector ? templateKeys([sector]).slice(0, COLUMNS) : [];
        const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
        // Best values per column, computed once (ties all marked).
        const best = new Map(keys.map((k) => [k, bestIndices(metricDef(k), sorted.map((x) => metricValue(x, k)))]));
        return (
          <section key={sector || "none"} id={sector || "no-sector"} className="panel sector-group">
            <div className="panel-head">
              <h2 className="panel-title">
                {sector || "No sector"} <span className="muted" style={{ fontWeight: 400 }}>· {list.length}</span>
              </h2>
              {sector && list.length >= 2 && (
                <Link
                  className="btn small"
                  href={`/compare?${new URLSearchParams({ sector, ids: sorted.slice(0, 8).map((s) => s.id).join(",") }).toString()}`}
                >
                  Compare {Math.min(list.length, 8)} →
                </Link>
              )}
            </div>
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Company</th>
                    <th>Status</th>
                    <th>Stage</th>
                    {keys.map((k) => (
                      <th key={k} className="r">
                        {metricDef(k).label} <Info def={metricDef(k)} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <Link href={`/companies/${s.id}`} className="co-cell">
                          <Monogram name={s.name} />
                          <span className="co-name">{s.name}</span>
                        </Link>
                      </td>
                      <td><StatusBadge status={s.status} /></td>
                      <td style={{ whiteSpace: "nowrap" }}>{s.stage || "—"}</td>
                      {keys.map((k) => {
                        const def = metricDef(k);
                        const v = metricValue(s, k);
                        const isBest = best.get(k)!.has(sorted.indexOf(s));
                        return (
                          <td key={k} className="r num" style={isBest ? { color: "var(--ok)", fontWeight: 600 } : v == null ? { color: "var(--faint)" } : undefined}>
                            {isBest && "▲ "}
                            {fmtMetric(def.unit, v)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
