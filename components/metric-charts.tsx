"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTooltip } from "./bits";

export interface BarItem {
  id: string;
  name: string;
  value: number | null;
  highlight?: boolean;
  suffix?: ReactNode; // e.g. "(this deal)"
}

/** Horizontal bars for one measure across entities, largest first; missing values listed below. */
export function MetricBars({
  items,
  label,
  fmt,
  higherIsBetter = true,
}: {
  items: BarItem[];
  label: string;
  fmt: (v: number) => string;
  higherIsBetter?: boolean | null;
}) {
  const tip = useTooltip();
  const rows = items.filter((r) => r.value != null) as (BarItem & { value: number })[];
  rows.sort((a, b) => (higherIsBetter === false ? a.value - b.value : b.value - a.value));
  const missing = items.filter((r) => r.value == null).map((r) => r.name);
  // Zero baseline: negative values extend left of it, so the worst value is never the longest bar.
  const neg = Math.max(0, ...rows.map((r) => -r.value));
  const pos = Math.max(0, ...rows.map((r) => r.value));
  const span = pos + neg || 1;
  const zero = (neg / span) * 100;
  return (
    <div>
      {rows.map((r) => (
        <div
          key={r.id}
          className="hbar"
          style={{ gridTemplateColumns: "minmax(110px, 190px) 1fr 76px" }}
          {...tip.bind(
            <>
              <div style={{ fontWeight: 600 }}>{r.name}</div>
              <div className="num">{label}: {fmt(r.value)}</div>
            </>,
          )}
        >
          <span style={{ fontWeight: r.highlight ? 600 : 400, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {r.name}
            {r.suffix && <span className="muted" style={{ fontWeight: 400 }}> {r.suffix}</span>}
          </span>
          <div className="track">
            {neg > 0 && <div className="hbar-zero" style={{ left: `${zero}%` }} />}
            <div
              className="fill"
              style={{
                left: `${r.value < 0 ? zero - (-r.value / span) * 100 : zero}%`,
                width: `${(Math.abs(r.value) / span) * 100}%`,
                background: r.highlight ? "var(--signal)" : "var(--faint)",
                borderRadius: r.value < 0 ? "4px 0 0 4px" : undefined,
              }}
            />
          </div>
          <span className="val">{fmt(r.value)}</span>
        </div>
      ))}
      {!rows.length && <div className="field-value empty">No values for {label} yet.</div>}
      {missing.length > 0 && (
        <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
          No data for: {missing.join(", ")}
        </div>
      )}
      {tip.node}
    </div>
  );
}

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

/** Axis range that always includes 0 and extends to negative values when there are any. */
function range(vals: number[]): [number, number] {
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  const hi = max > 0 ? niceMax(max) : 0;
  const lo = min < 0 ? -niceMax(-min) : 0;
  return hi === lo ? [lo, lo + 1] : [lo, hi];
}

export interface ScatterItem {
  id: string;
  name: string;
  x: number | null;
  y: number | null;
  highlight?: boolean;
}

/** Positioning map: one KPI on each axis, every entity a labelled point. */
export function MetricScatter({
  items,
  xLabel,
  yLabel,
  fmtX,
  fmtY,
}: {
  items: ScatterItem[];
  xLabel: string;
  yLabel: string;
  fmtX: (v: number) => string;
  fmtY: (v: number) => string;
}) {
  const tip = useTooltip();
  const pts = items.filter((p) => p.x != null && p.y != null) as (ScatterItem & { x: number; y: number })[];
  const missing = items.filter((p) => p.x == null || p.y == null).map((p) => p.name);
  // Draw in real pixels so labels keep their size at any panel width.
  const wrap = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(300, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 320;
  const pad = { l: 64, r: 24, t: 16, b: 40 };
  const [x0, x1] = range(pts.map((p) => p.x));
  const [y0, y1] = range(pts.map((p) => p.y));
  const sx = (v: number) => pad.l + ((v - x0) / (x1 - x0)) * (W - pad.l - pad.r);
  const sy = (v: number) => H - pad.b - ((v - y0) / (y1 - y0)) * (H - pad.t - pad.b);
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  if (!pts.length)
    return <div ref={wrap} className="field-value empty">Need values for both {xLabel} and {yLabel} to plot.</div>;

  return (
    <div ref={wrap}>
      <svg className="chart-svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${yLabel} vs ${xLabel}`}>
        {ticks.map((t) => {
          const xv = x0 + t * (x1 - x0);
          const yv = y0 + t * (y1 - y0);
          return (
            <g key={t}>
              <line className="gridline" x1={pad.l} x2={W - pad.r} y1={sy(yv)} y2={sy(yv)} />
              <text className="axis" x={pad.l - 8} y={sy(yv) + 3} textAnchor="end">{fmtY(yv)}</text>
              <text className="axis" x={sx(xv)} y={H - pad.b + 16} textAnchor="middle">{fmtX(xv)}</text>
            </g>
          );
        })}
        {x0 < 0 && <line x1={sx(0)} x2={sx(0)} y1={pad.t} y2={H - pad.b} stroke="var(--line-strong)" />}
        {y0 < 0 && <line x1={pad.l} x2={W - pad.r} y1={sy(0)} y2={sy(0)} stroke="var(--line-strong)" />}
        <text className="axis" x={(pad.l + W - pad.r) / 2} y={H - 4} textAnchor="middle">{xLabel} →</text>
        <text className="axis" transform={`translate(12 ${(pad.t + H - pad.b) / 2}) rotate(-90)`} textAnchor="middle">{yLabel} →</text>
        {pts.map((p) => (
          <g key={p.id} {...tip.bind(
            <>
              <div style={{ fontWeight: 600 }}>{p.name}</div>
              <div className="num">{xLabel}: {fmtX(p.x)}</div>
              <div className="num">{yLabel}: {fmtY(p.y)}</div>
            </>,
          )}>
            <circle cx={sx(p.x)} cy={sy(p.y)} r={14} fill="transparent" />
            <circle
              cx={sx(p.x)}
              cy={sy(p.y)}
              r={p.highlight ? 7 : 5.5}
              fill={p.highlight ? "var(--signal)" : "var(--faint)"}
              stroke="var(--panel-solid)"
              strokeWidth={2}
            />
            <text
              x={sx(p.x) + (sx(p.x) > W - 140 ? -10 : 10)}
              y={sy(p.y) - 8}
              textAnchor={sx(p.x) > W - 140 ? "end" : "start"}
              style={{ fontSize: 12.5, fill: "var(--ink)", fontWeight: p.highlight ? 600 : 400 }}
            >
              {p.name}
            </text>
          </g>
        ))}
      </svg>
      {missing.length > 0 && (
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          Not plotted (missing a value): {missing.join(", ")}
        </div>
      )}
      {tip.node}
    </div>
  );
}
