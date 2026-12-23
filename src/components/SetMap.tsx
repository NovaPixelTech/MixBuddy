import { useMemo } from 'react';
import type { MixPlan, Track } from '../types';
import { formatTime, makeIdColor } from '../lib/audio';

type Props = {
  plan: MixPlan;
  tracks: Track[];
  playhead: number;
};

export function SetMap({ plan, tracks, playhead }: Props) {
  const trackById = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);

  // Build a continuous energy curve across the whole mix, weighted by segment length
  const curve = useMemo(() => {
    const points = 140;
    const out: number[] = [];
    for (let i = 0; i <= points; i++) {
      const t = (i / points) * plan.totalDuration;
      const item = plan.items.find((it) => t >= it.startAt && t < it.startAt + (it.outAt - it.inAt) / it.playbackRate)
        ?? plan.items[plan.items.length - 1];
      if (!item) { out.push(0.3); continue; }
      const length = (item.outAt - item.inAt) / item.playbackRate;
      const local = Math.max(0, Math.min(1, (t - item.startAt) / Math.max(0.01, length)));
      const track = trackById.get(item.trackId);
      const arr = track?.analysis?.beatMap.energyCurve;
      const a = arr ? arr[Math.min(arr.length - 1, Math.floor(local * arr.length))] : item.startAt === 0 ? 0.2 : 0.7;
      // apply fade envelope
      const fadeIn = local * length < item.fadeIn ? Math.max(0.05, (local * length) / Math.max(0.1, item.fadeIn)) : 1;
      const fadeOut = (1 - local) * length < item.fadeOut ? Math.max(0.05, ((1 - local) * length) / Math.max(0.1, item.fadeOut)) : 1;
      out.push(Math.max(0.04, a * Math.min(fadeIn, fadeOut)));
    }
    return out;
  }, [plan, trackById]);

  const areaPath = useMemo(() => {
    const w = 1000;
    const h = 120;
    const line = curve.map((v, i) => `${(i / (curve.length - 1)) * w},${h - v * (h - 12) - 4}`).join(' L ');
    return `M 0,${h} L ${line} L ${w},${h} Z`;
  }, [curve]);

  const strokePath = useMemo(() => {
    const w = 1000;
    const h = 120;
    return 'M ' + curve.map((v, i) => `${(i / (curve.length - 1)) * w},${h - v * (h - 12) - 4}`).join(' L ');
  }, [curve]);

  return (
    <div className="setmap">
      <div className="setmap-head">
        <div>
          <p className="setmap-eyebrow">Beatmap &amp; energy flow</p>
          <h3 className="setmap-title">Your set, mapped out</h3>
        </div>
        <div className="setmap-legend">
          <span><i className="dot-intro" /> Intro</span>
          <span><i className="dot-blend" /> Beat-matched blend</span>
          <span><i className="dot-outro" /> Outro</span>
        </div>
      </div>

      <div className="setmap-chart">
        <svg viewBox="0 0 1000 120" preserveAspectRatio="none" role="img" aria-label="Mix energy curve">
          <defs>
            <linearGradient id="energyFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#a3ff12" stopOpacity="0.45" />
              <stop offset="100%" stopColor="#a3ff12" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          {[30, 60, 90].map((y) => <line key={y} x1="0" x2="1000" y1={y} y2={y} stroke="rgba(255,255,255,0.05)" strokeWidth="1" />)}
          <path d={areaPath} fill="url(#energyFill)" />
          <path d={strokePath} fill="none" stroke="#a3ff12" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          {plan.parts.map((p, i) => {
            const x = (p.startAt / Math.max(0.01, plan.totalDuration)) * 1000;
            const color = p.kind === 'intro' ? '#7cffc4' : p.kind === 'outro' ? '#ff4fd8' : 'rgba(255,255,255,0.4)';
            return <line key={i} x1={x} x2={x} y1="0" y2="120" stroke={color} strokeWidth="1" strokeDasharray="4 5" vectorEffect="non-scaling-stroke" />;
          })}
        </svg>
        {plan.totalDuration > 0 && (
          <div className="setmap-playhead" style={{ left: `${(playhead / plan.totalDuration) * 100}%` }} />
        )}
        <div className="setmap-times">
          <span>0:00</span>
          <span>{formatTime(plan.totalDuration / 2)}</span>
          <span>{formatTime(plan.totalDuration)}</span>
        </div>
      </div>

      <div className="part-list">
        {plan.parts.map((p, i) => {
          const from = p.fromTrackId ? trackById.get(p.fromTrackId) : undefined;
          const to = p.toTrackId ? trackById.get(p.toTrackId) : undefined;
          const label = p.kind === 'intro'
            ? `Intro · ${to?.name || 'Set opener'}`
            : p.kind === 'outro'
              ? `Outro · ${from?.name || 'Set closer'}`
              : `${from?.name || 'A'} → ${to?.name || 'B'}`;
          const desc = p.kind === 'intro'
            ? `${formatTime(p.duration)} filter open`
            : p.kind === 'outro'
              ? `${formatTime(p.duration)} filter close`
              : `${p.beats}-beat blend · ${formatTime(p.duration)}`;
          return (
            <div className={`part-card part-${p.kind}`} key={i}>
              <span className="part-icon">{p.kind === 'intro' ? '↗' : p.kind === 'outro' ? '↘' : '⇄'}</span>
              <div className="part-text">
                <span className="part-label" title={label}>{label}</span>
                <span className="part-desc">{desc} · {formatTime(p.startAt)}</span>
              </div>
              {to && p.kind !== 'outro' && <span className="part-color" style={{ background: makeIdColor(to.id) }} />}
              {from && p.kind === 'outro' && <span className="part-color" style={{ background: makeIdColor(from.id) }} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
