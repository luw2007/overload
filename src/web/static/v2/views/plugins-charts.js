/**
 * Plugins Native Page SVG Chart Renderers (Zero-dependency Preact-lite VDOM).
 * Supports `svg_line` (multi-series line chart) and `svg_rrg` (OpenBB Relative Rotation Graph).
 */

import { h } from "../vendor/preact-lite.js";

const LINE_PALETTE = Object.freeze(["var(--v2-accent)", "var(--v2-ok)", "var(--v2-warn)", "var(--v2-danger)", "var(--v2-muted)"]);
const QUADRANT_META = Object.freeze([
  { id: "Leading", label: "Leading 领涨", color: "var(--v2-ok)" },
  { id: "Improving", label: "Improving 改善", color: "var(--v2-accent)" },
  { id: "Weakening", label: "Weakening 转弱", color: "var(--v2-warn)" },
  { id: "Lagging", label: "Lagging 落后", color: "var(--v2-danger)" },
]);
const QUADRANT_COLOR = Object.freeze({ Leading: "var(--v2-ok)", Improving: "var(--v2-accent)", Weakening: "var(--v2-warn)", Lagging: "var(--v2-danger)" });
const SAFE_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|var\(--[a-zA-Z0-9-]+\)|[a-zA-Z]{3,20}|rgba?\([\d.,\s%]+\)|hsla?\([\d.,\s%]+\))$/;

const safeColor = (color, fallback) => (typeof color === "string" && SAFE_COLOR_RE.test(color.trim()) ? color.trim() : fallback);
const toFinite = (v) => (v === null || v === undefined || v === "" || typeof v === "boolean" ? NaN : (Number.isFinite(Number(v)) ? Number(v) : NaN));

function formatVal(val, format = "num") {
  if (!Number.isFinite(val)) return "—";
  if (format === "pct") return `${(val * 100).toFixed(1)}%`;
  const abs = Math.abs(val);
  if (format === "currency") {
    if (abs >= 1e6) return `${(val / 1e6).toFixed(2)}M`;
    if (abs >= 1e4) return `${(val / 1e3).toFixed(1)}k`;
    return val.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  if (abs >= 1e4) return `${(val / 1e3).toFixed(1)}k`;
  return abs >= 100 ? val.toFixed(0) : abs >= 10 ? val.toFixed(1) : val.toFixed(2);
}

function renderCardShell(section, kind, key, ...body) {
  return h("div", { key, class: "v2-native-section v2-svg-chart-card", "data-chart-kind": kind },
    section?.title ? h("h5", { class: "v2-plugin-subhead" }, String(section.title)) : null,
    section?.subtitle ? h("p", { class: "v2-plugin-row__desc" }, String(section.subtitle)) : null,
    ...body);
}

/** Renders a responsive multi-series SVG line chart for `section.kind === "svg_line"`. */
export function renderSvgLineChartVNode(section, key = null) {
  const rawSeries = Array.isArray(section?.series) ? section.series : [];
  const labels = Array.isArray(section?.labels) ? section.labels.map((x) => String(x ?? "")) : [];
  const fmt = section?.valueFormat === "currency" || section?.valueFormat === "pct" ? section.valueFormat : "num";

  const series = rawSeries.map((s, idx) => ({
    name: String(s?.name || `Series ${idx + 1}`),
    values: Array.isArray(s?.values) ? s.values.map(toFinite) : [],
    color: safeColor(s?.color, LINE_PALETTE[idx % LINE_PALETTE.length]),
    dashed: Boolean(s?.dashed),
  }));

  const allVals = [];
  let maxLen = labels.length;
  for (const s of series) {
    if (s.values.length > maxLen) maxLen = s.values.length;
    for (const v of s.values) if (Number.isFinite(v)) allVals.push(v);
  }
  if (allVals.length === 0) {
    return renderCardShell(section, "svg_line", key, h("p", { class: "v2-empty" }, "暂无有效曲线数据"));
  }

  const W = 680, H = 220, padL = 62, padR = 18, padT = 14, padB = 28;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const rawMin = Math.min(...allVals), rawMax = Math.max(...allVals);
  const padY = rawMin === rawMax ? Math.max(Math.abs(rawMin) * 0.05, 1) : (rawMax - rawMin) * 0.06;
  const yMin = rawMin - padY, yMax = rawMax + padY, ySpan = yMax - yMin || 1;
  const xOf = (i) => (maxLen <= 1 ? padL + plotW / 2 : padL + (i / (maxLen - 1)) * plotW);
  const yOf = (v) => padT + (1 - (v - yMin) / ySpan) * plotH;

  const yTicks = [{ val: yMax, y: padT }, { val: (yMin + yMax) / 2, y: padT + plotH / 2 }, { val: yMin, y: padT + plotH }];
  const xTicks = [];
  if (labels.length === 1) xTicks.push({ text: labels[0], x: xOf(0), anchor: "middle" });
  else if (labels.length >= 2) {
    xTicks.push({ text: labels[0], x: padL, anchor: "start" });
    const midIdx = Math.floor((labels.length - 1) / 2);
    if (labels.length >= 3 && midIdx > 0 && midIdx < labels.length - 1) xTicks.push({ text: labels[midIdx], x: xOf(midIdx), anchor: "middle" });
    xTicks.push({ text: labels[labels.length - 1], x: padL + plotW, anchor: "end" });
  }

  const pathNodes = [];
  const legendItems = [];
  for (let si = 0; si < series.length; si += 1) {
    const s = series[si];
    const segments = [];
    let cur = [], lastPt = null;
    for (let i = 0; i < s.values.length; i += 1) {
      const v = s.values[i];
      if (Number.isFinite(v)) {
        const pt = { v, x: xOf(i), y: yOf(v) };
        cur.push(pt);
        lastPt = pt;
      } else if (cur.length > 0) {
        segments.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) segments.push(cur);

    segments.forEach((seg, gi) => {
      if (seg.length < 2) return;
      pathNodes.push(h("polyline", {
        key: `pl-${si}-${gi}`, fill: "none", stroke: s.color, "stroke-width": s.dashed ? "1.75" : "2.2",
        "stroke-dasharray": s.dashed ? "5 4" : null, "stroke-linecap": "round", "stroke-linejoin": "round",
        points: seg.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "),
      }));
    });
    if (lastPt) {
      pathNodes.push(h("circle", {
        key: `end-${si}`, cx: lastPt.x.toFixed(1), cy: lastPt.y.toFixed(1), r: "3.8",
        fill: s.color, stroke: "var(--v2-surface)", "stroke-width": "1.5",
      }, h("title", null, `${s.name}: ${formatVal(lastPt.v, fmt)}`)));
    }
    legendItems.push(h("span", { key: `lg-${si}`, class: "v2-svg-legend__item" },
      h("span", { class: `v2-svg-swatch${s.dashed ? " v2-svg-swatch--dashed" : ""}`, style: s.dashed ? { color: s.color } : { background: s.color } }),
      h("span", { class: "v2-svg-legend__name" }, s.name),
      h("span", { class: "v2-svg-legend__val v2-mono" }, lastPt ? formatVal(lastPt.v, fmt) : "—"),
    ));
  }

  return renderCardShell(
    section, "svg_line", key,
    h("svg", { viewBox: `0 0 ${W} ${H}`, class: "v2-svg-chart", role: "img", "aria-label": String(section?.title || "折线图") },
      yTicks.map((t, i) => h("line", { key: `gy-${i}`, x1: padL, y1: t.y.toFixed(1), x2: padL + plotW, y2: t.y.toFixed(1), stroke: "var(--v2-border)", "stroke-width": i === 2 ? "1.2" : "1", "stroke-dasharray": i === 2 ? null : "3 3" })),
      yTicks.map((t, i) => h("text", { key: `yl-${i}`, x: padL - 8, y: t.y.toFixed(1), "text-anchor": "end", "dominant-baseline": "middle", fill: "var(--v2-muted)", "font-size": "11" }, formatVal(t.val, fmt))),
      xTicks.map((t, i) => h("text", { key: `xl-${i}`, x: t.x.toFixed(1), y: H - 8, "text-anchor": t.anchor, fill: "var(--v2-muted)", "font-size": "11" }, t.text)),
      pathNodes,
    ),
    h("div", { class: "v2-svg-legend" }, legendItems),
  );
}

function readTailCoords(tail) {
  if (!Array.isArray(tail)) return [];
  const out = [];
  for (const pt of tail.slice(-6)) {
    const x = Array.isArray(pt) ? toFinite(pt[0]) : toFinite(pt?.rs_ratio);
    const y = Array.isArray(pt) ? toFinite(pt[1]) : toFinite(pt?.rs_mom);
    if (Number.isFinite(x) && Number.isFinite(y)) out.push([x, y]);
  }
  return out;
}

function inferQuadrant(rsRatio, rsMom, raw) {
  if (raw && Object.hasOwn(QUADRANT_COLOR, raw)) return raw;
  return rsRatio >= 100 ? (rsMom >= 100 ? "Leading" : "Weakening") : (rsMom >= 100 ? "Improving" : "Lagging");
}

function placeRrgLabel(px, py, text, placed, bounds) {
  const w = Math.max(24, text.length * 6.3), hBox = 12;
  const candidates = [
    [px + 7, py + 3, "start"], [px, py - 9, "middle"], [px - 7, py + 3, "end"], [px, py + 15, "middle"],
    [px + 6, py - 8, "start"], [px - 6, py - 8, "end"], [px + 6, py + 14, "start"], [px - 6, py + 14, "end"],
  ];
  let best = null, bestScore = Infinity;
  for (const [x, y, anchor] of candidates) {
    const x0 = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
    const y0 = y - hBox + 2, x1 = x0 + w, y1 = y0 + hBox;
    if (x0 < bounds.minX || x1 > bounds.maxX || y0 < bounds.minY || y1 > bounds.maxY) continue;
    let overlap = 0;
    for (const b of placed) overlap += Math.max(0, Math.min(x1, b.x1) - Math.max(x0, b.x0)) * Math.max(0, Math.min(y1, b.y1) - Math.max(y0, b.y0));
    if (overlap === 0) { placed.push({ x0, y0, x1, y1 }); return { x, y, anchor }; }
    if (overlap < bestScore) { bestScore = overlap; best = { x, y, anchor, box: { x0, y0, x1, y1 } }; }
  }
  const fb = best || { x: Math.min(Math.max(px + 7, bounds.minX), bounds.maxX - w), y: Math.min(Math.max(py - 8, bounds.minY + hBox), bounds.maxY), anchor: "start", box: { x0: px, y0: py - hBox, x1: px + w, y1: py } };
  placed.push(fb.box);
  return { x: fb.x, y: fb.y, anchor: fb.anchor };
}

/** Renders a responsive SVG Relative Rotation Graph (RRG) for `section.kind === "svg_rrg"`. */
export function renderSvgRrgChartVNode(section, key = null) {
  const rawPts = Array.isArray(section?.points) ? section.points : [];
  const points = [];
  for (const p of rawPts) {
    const rsRatio = toFinite(p?.rs_ratio), rsMom = toFinite(p?.rs_mom);
    if (!Number.isFinite(rsRatio) || !Number.isFinite(rsMom)) continue;
    points.push({ symbol: String(p?.symbol || "—"), rs_ratio: rsRatio, rs_mom: rsMom, quadrant: inferQuadrant(rsRatio, rsMom, p?.quadrant), tail: readTailCoords(p?.tail) });
  }
  if (points.length === 0) {
    return renderCardShell(section, "svg_rrg", key, h("p", { class: "v2-empty" }, "暂无有效 RRG 轮动数据"));
  }

  let maxDx = 2, maxDy = 2;
  for (const pt of points) {
    maxDx = Math.max(maxDx, Math.abs(pt.rs_ratio - 100));
    maxDy = Math.max(maxDy, Math.abs(pt.rs_mom - 100));
    for (const [tx, ty] of pt.tail) { maxDx = Math.max(maxDx, Math.abs(tx - 100)); maxDy = Math.max(maxDy, Math.abs(ty - 100)); }
  }
  maxDx *= 1.16;
  maxDy *= 1.16;

  const W = 680, H = 340, padL = 48, padR = 20, padT = 18, padB = 30;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const cx0 = padL + plotW / 2, cy0 = padT + plotH / 2;
  const xOf = (v) => cx0 + ((v - 100) / maxDx) * (plotW / 2);
  const yOf = (v) => cy0 - ((v - 100) / maxDy) * (plotH / 2);

  const bounds = { minX: padL + 4, maxX: padL + plotW - 4, minY: padT + 18, maxY: padT + plotH - 14 };
  const placed = [], tailNodes = [], dotNodes = [], labelNodes = [];
  const counts = { Leading: 0, Improving: 0, Weakening: 0, Lagging: 0 };

  points.forEach((pt, i) => {
    counts[pt.quadrant] = (counts[pt.quadrant] || 0) + 1;
    const color = QUADRANT_COLOR[pt.quadrant] || "var(--v2-muted)";
    const px = xOf(pt.rs_ratio), py = yOf(pt.rs_mom);
    if (pt.tail.length > 0) {
      const chain = pt.tail.map(([tx, ty]) => [xOf(tx), yOf(ty)]);
      const last = chain[chain.length - 1];
      if (!last || Math.hypot(last[0] - px, last[1] - py) > 0.5) chain.push([px, py]);
      if (chain.length >= 2) {
        tailNodes.push(h("polyline", { key: `tail-${i}`, fill: "none", stroke: color, "stroke-width": "1.5", "stroke-opacity": "0.55", "stroke-linecap": "round", "stroke-linejoin": "round", points: chain.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ") }));
      }
    }
    dotNodes.push(h("circle", { key: `pt-${i}`, cx: px.toFixed(1), cy: py.toFixed(1), r: "4.6", fill: color, stroke: "var(--v2-surface)", "stroke-width": "1.5" },
      h("title", null, `${pt.symbol} (${pt.quadrant}) · RS-Ratio ${pt.rs_ratio.toFixed(2)} · RS-Mom ${pt.rs_mom.toFixed(2)}`)));
    const pos = placeRrgLabel(px, py, pt.symbol, placed, bounds);
    labelNodes.push(h("text", { key: `lbl-${i}`, x: pos.x.toFixed(1), y: pos.y.toFixed(1), "text-anchor": pos.anchor, class: "v2-svg-rrg-label", fill: "var(--v2-text)", "font-size": "10.5" }, pt.symbol));
  });

  const quadBoxes = [
    [padL, padT, "var(--v2-accent)", padL + 8, padT + 15, "start", "Improving 改善"],
    [cx0, padT, "var(--v2-ok)", padL + plotW - 8, padT + 15, "end", "Leading 领涨"],
    [padL, cy0, "var(--v2-danger)", padL + 8, padT + plotH - 7, "start", "Lagging 落后"],
    [cx0, cy0, "var(--v2-warn)", padL + plotW - 8, padT + plotH - 7, "end", "Weakening 转弱"],
  ];
  const axisLabels = [
    [padL - 6, padT + 4, "end", (100 + maxDy).toFixed(1)], [padL - 6, cy0 + 3, "end", "100"], [padL - 6, padT + plotH, "end", (100 - maxDy).toFixed(1)],
    [padL, H - 10, "start", (100 - maxDx).toFixed(1)], [cx0, H - 10, "middle", "RS-Ratio 100"], [padL + plotW, H - 10, "end", (100 + maxDx).toFixed(1)],
  ];

  return renderCardShell(
    section, "svg_rrg", key,
    h("svg", { viewBox: `0 0 ${W} ${H}`, class: "v2-svg-chart v2-svg-chart--rrg", role: "img", "aria-label": String(section?.title || "RRG 相对轮动图") },
      quadBoxes.map(([rx, ry, fill], i) => h("rect", { key: `qr-${i}`, x: rx, y: ry, width: plotW / 2, height: plotH / 2, fill, "fill-opacity": "0.08" })),
      h("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "none", stroke: "var(--v2-border)", "stroke-width": "1" }),
      h("line", { x1: cx0, y1: padT, x2: cx0, y2: padT + plotH, stroke: "var(--v2-border-strong, var(--v2-border))", "stroke-width": "1.2", "stroke-dasharray": "4 4" }),
      h("line", { x1: padL, y1: cy0, x2: padL + plotW, y2: cy0, stroke: "var(--v2-border-strong, var(--v2-border))", "stroke-width": "1.2", "stroke-dasharray": "4 4" }),
      quadBoxes.map(([, , fill, tx, ty, anchor, text], i) => h("text", { key: `qt-${i}`, x: tx, y: ty, "text-anchor": anchor, fill, "font-size": "11", "font-weight": "600" }, text)),
      axisLabels.map(([x, y, anchor, text], i) => h("text", { key: `ax-${i}`, x, y, "text-anchor": anchor, fill: "var(--v2-muted)", "font-size": "10.5" }, text)),
      tailNodes, dotNodes, labelNodes,
    ),
    h("div", { class: "v2-svg-legend" }, QUADRANT_META.map((q) => h("span", { key: q.id, class: "v2-svg-legend__item" },
      h("span", { class: "v2-svg-swatch", style: { background: q.color } }),
      h("span", { class: "v2-svg-legend__name" }, q.label),
      h("span", { class: "v2-svg-legend__val v2-mono" }, String(counts[q.id] || 0)),
    ))),
  );
}
