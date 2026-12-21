import { useState } from 'react';
import type { RefactorFile } from '@cq/shared';

export const GRADE_COLORS: Record<string, string> = {
  A: 'var(--ok)',
  B: 'var(--sev-low)',
  C: 'var(--sev-medium)',
  D: 'var(--sev-high)',
  F: 'var(--sev-critical)',
};

const W = 1100;
const H = 700;
const L = 52;
const R = 16;
const T = 16;
const B = 44;
const RMIN = 3;
const RMAX = 10;
/** How far a dot may be moved sideways to get out from under another. */
const NUDGE = 45;
/** Files named on the chart itself; the rest are named on hover. */
const LABELLED = 6;

/** Churn (square-root scale) against health score: the bottom right is what to refactor first. */
export function HotspotChart({ files, onPick }: { files: RefactorFile[]; onPick: (f: RefactorFile) => void }) {
  const [hover, setHover] = useState<{ file: RefactorFile; x: number; y: number } | null>(null);
  const maxChurn = Math.max(1, ...files.map((f) => f.churn ?? 0));
  const maxSloc = Math.max(1, ...files.map((f) => f.sloc));
  const x = (churn: number) => L + RMAX + (W - L - R - 2 * RMAX) * Math.sqrt(churn / maxChurn);
  const y = (score: number) => H - B - RMAX - ((H - B - T - 2 * RMAX) * score) / 100;
  // Biggest first, so small files are drawn on top instead of hidden under big ones.
  const points = files
    .map((f) => ({ f, cx: x(f.churn ?? 0), cy: y(f.score), r: RMIN + (RMAX - RMIN) * Math.sqrt(f.sloc / maxSloc) }))
    .sort((a, b) => b.r - a.r);
  // Files often share a commit count and score. Height (the score) stays exact; a dot that would
  // cover another moves sideways to the nearest free spot, or stays put when there is none close.
  points.forEach((p, i) => {
    const free = (cx: number) => points.slice(0, i).every((o) => Math.hypot(o.cx - cx, o.cy - p.cy) >= (o.r + p.r) * 0.9);
    for (let d = 0; d <= NUDGE; d += 3) {
      const cx = [p.cx + d, p.cx - d].find((c) => c >= L + p.r && c <= W - R - p.r && free(c));
      if (cx !== undefined) {
        p.cx = cx;
        break;
      }
    }
  });
  const ticks = [...new Set([0, 0.05, 0.2, 0.45, 0.7, 1].map((t) => Math.round(t * maxChurn)))];

  const labels: { name: string; x: number; y: number; end: boolean }[] = [];
  for (const p of [...points].sort((a, b) => (b.f.hotspot ?? 0) - (a.f.hotspot ?? 0))) {
    if (labels.length >= LABELLED) break;
    const name = p.f.path.split('/').pop()!;
    const width = name.length * 7;
    // Right of the dot, else left of it: whichever does not run over another dot or label. With no
    // clear side, the file is left to the tooltip.
    for (const end of [false, true]) {
      const left = end ? p.cx - p.r - 4 - width : p.cx + p.r + 4;
      const covered = points.some((o) => o !== p && Math.abs(o.cy - p.cy) < o.r + 6 && o.cx + o.r > left && o.cx - o.r < left + width);
      const at = { name, x: end ? left + width : left, y: p.cy + 4, end };
      if (left >= L && left + width <= W - R && !covered && !labels.some((o) => Math.abs(o.y - at.y) < 13 && Math.abs(o.x - at.x) < 130)) {
        labels.push(at);
        break;
      }
    }
  }
  const hovered = points.find((p) => p.f === hover?.file);
  // The dot under the pointer, then any it still touches: a crowded spot lists them all.
  const here = hovered
    ? [hovered, ...points.filter((p) => p !== hovered && Math.hypot(p.cx - hovered.cx, p.cy - hovered.cy) < Math.max(p.r, hovered.r))].map((p) => p.f)
    : [];

  return (
    <div className="rf-scroll rf-chart">
      <div className="rf-legend small muted">
        <span>Grade</span>
        {Object.entries(GRADE_COLORS).map(([g, color]) => (
          <span key={g}>
            <i style={{ background: color }} />
            {g}
          </span>
        ))}
        <span>Dot size: lines of code. Bottom right (unhealthy and often changed) is where to start.</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Churn against health score for ${files.length} files`}>
        {[0, 20, 40, 60, 80, 100].map((s) => (
          <g key={s}>
            <line x1={L} x2={W - R} y1={y(s)} y2={y(s)} />
            <text x={L - 8} y={y(s) + 4} textAnchor="end">
              {s}
            </text>
          </g>
        ))}
        {ticks.map((c) => (
          <text key={c} x={x(c)} y={H - B + 17} textAnchor="middle">
            {c}
          </text>
        ))}
        <text x={(L + W - R) / 2} y={H - 8} textAnchor="middle">
          Commits in the churn window →
        </text>
        <text transform={`translate(14 ${(T + H - B) / 2}) rotate(-90)`} textAnchor="middle">
          Health score →
        </text>
        {points.map((p) => (
          <circle
            key={p.f.path}
            className={hover?.file === p.f ? 'on' : undefined}
            cx={p.cx}
            cy={p.cy}
            r={p.r}
            style={{ fill: GRADE_COLORS[p.f.grade] }}
            onMouseEnter={(e) => setHover({ file: p.f, x: e.clientX, y: e.clientY })}
            onMouseLeave={() => setHover(null)}
            onClick={() => onPick(p.f)}
          />
        ))}
        {labels.map((l) => (
          <text key={`${l.name}:${l.y}`} className="mark" x={l.x} y={l.y} textAnchor={l.end ? 'end' : 'start'} pointerEvents="none">
            {l.name}
          </text>
        ))}
      </svg>
      {hover && (
        <div className="rf-tip small" style={{ left: Math.min(hover.x + 14, window.innerWidth - 440), top: hover.y + 14 }}>
          {here.slice(0, 8).map((f) => (
            <div key={f.path}>
              <b>{f.path}</b> · {f.grade} {f.score} · {f.churn ?? 0} commits · {f.sloc} lines
              {f.functions.length ? ` · ${f.functions.length} flagged` : ''}
            </div>
          ))}
          {here.length > 8 && <div className="muted">and {here.length - 8} more</div>}
        </div>
      )}
    </div>
  );
}
