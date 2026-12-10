import type { MasterReport } from './masterClient.ts';

const PINK = '#ff2e97';
const CYAN = '#19e3ff';
const ORANGE = '#ff9a3c';

/** A horizontal scale with a "before" and an "after" marker and an optional target line. */
export function RangeMeter({
  label,
  min,
  max,
  before,
  after,
  marker,
  markerLabel,
  unit,
  dangerAbove,
}: {
  label: string;
  min: number;
  max: number;
  before: number;
  after: number;
  marker?: number;
  markerLabel?: string;
  unit: string;
  dangerAbove?: number;
}) {
  const pos = (v: number) => `${Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100))}%`;
  return (
    <div className="rounded-xl border border-[#3a1d63] bg-[#1a0836]/80 p-4">
      <div className="flex items-baseline justify-between">
        <div className="text-xs font-bold uppercase tracking-widest text-[#b79ad6]">{label}</div>
        <div className="font-mono text-sm">
          <span style={{ color: CYAN }}>{before.toFixed(1)}</span>
          <span className="mx-2 text-[#7c5ba3]">→</span>
          <span style={{ color: PINK }} className="text-lg font-bold">
            {after.toFixed(1)}
          </span>
          <span className="ml-1 text-xs text-[#7c5ba3]">{unit}</span>
        </div>
      </div>
      <div className="relative mt-4 h-3 rounded-full bg-[#2b1252]">
        {dangerAbove !== undefined && (
          <div
            className="absolute inset-y-0 right-0 rounded-r-full bg-[#ff3b3b]/30"
            style={{ left: pos(dangerAbove) }}
            title="Over full scale"
          />
        )}
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: pos(after), background: `linear-gradient(90deg, ${ORANGE}, ${PINK})`, boxShadow: `0 0 14px ${PINK}88` }}
        />
        {marker !== undefined && (
          <div className="absolute -top-1.5 h-6 w-0.5 bg-white" style={{ left: pos(marker) }} title={markerLabel} />
        )}
        <div
          className="absolute -top-1 h-5 w-1 rounded"
          style={{ left: pos(before), background: CYAN, boxShadow: `0 0 8px ${CYAN}` }}
          title={`Before: ${before.toFixed(1)} ${unit}`}
        />
      </div>
      <div className="mt-2 flex justify-between font-mono text-[10px] text-[#7c5ba3]">
        <span>{min}</span>
        {marker !== undefined && (
          <span className="text-white/80">
            {markerLabel} {marker}
          </span>
        )}
        <span>{max}</span>
      </div>
    </div>
  );
}

const AXIS_HZ = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

/** Average spectrum before (cyan) and after (pink), log-frequency axis, shared dB scale. */
export function SpectrumMeter({ spectrum }: { spectrum: MasterReport['spectrum'] }) {
  const W = 1000;
  const H = 260;
  const { freqs_hz: freqs, before_db: before, after_db: after } = spectrum;
  const top = Math.max(...before, ...after) + 3;
  const bottom = top - 66;
  const x = (i: number) => (i / (freqs.length - 1)) * W;
  const y = (db: number) => H - 22 - ((Math.max(bottom, db) - bottom) / (top - bottom)) * (H - 34);
  const line = (v: number[]) => v.map((d, i) => `${x(i).toFixed(1)},${y(d).toFixed(1)}`).join(' ');
  const axis = AXIS_HZ.map((hz) => {
    const nearest = freqs.reduce((best, f, i) => (Math.abs(Math.log(f / hz)) < Math.abs(Math.log(freqs[best] / hz)) ? i : best), 0);
    return { hz, x: x(nearest) };
  }).filter((a, i, all) => i === 0 || a.x !== all[i - 1].x);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="h-64 w-full rounded-xl border border-[#3a1d63] bg-[#1a0836]/80"
      role="img"
      aria-label="Average spectrum before and after mastering"
    >
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1={0} x2={W} y1={12 + f * (H - 34)} y2={12 + f * (H - 34)} stroke="#3a1d63" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      ))}
      <polygon points={`0,${H - 22} ${line(after)} ${W},${H - 22}`} fill={PINK} fillOpacity={0.16} />
      <polyline points={line(before)} fill="none" stroke={CYAN} strokeWidth={2} vectorEffect="non-scaling-stroke" />
      <polyline points={line(after)} fill="none" stroke={PINK} strokeWidth={2.5} vectorEffect="non-scaling-stroke" style={{ filter: `drop-shadow(0 0 4px ${PINK})` }} />
      {axis.map((a) => (
        <g key={a.hz}>
          <line x1={a.x} x2={a.x} y1={12} y2={H - 22} stroke="#3a1d63" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />
          <text x={a.x} y={H - 6} fill="#7c5ba3" fontSize={13} textAnchor="middle" style={{ fontFamily: 'ui-monospace, monospace' }}>
            {a.hz >= 1000 ? `${a.hz / 1000}k` : a.hz}
          </text>
        </g>
      ))}
    </svg>
  );
}
