import { useMemo } from 'react';
import type { MixEventKind, MixPlan } from '../types';
import { formatTime } from '../lib/audio';

type Props = {
  plan: Pick<MixPlan, 'energyCurve' | 'events' | 'totalDuration' | 'maxSimultaneous'>;
  playhead: number;
  eyebrow?: string;
  title?: string;
  deckLabel?: string;
};

const EVENT_COLORS: Record<MixEventKind, string> = {
  intro: '#7cffc4',
  'layer-in': '#a3ff12',
  'layer-out': '#ff8a9a',
  'bass-swap': '#ffb84d',
  loop: '#7c9cff',
  peak: '#ff4fd8',
  breakdown: '#7c9cff',
  outro: '#ff4fd8',
};

const EVENT_ICONS: Record<MixEventKind, string> = {
  intro: '↗',
  'layer-in': '＋',
  'layer-out': '－',
  'bass-swap': '⇄',
  loop: '↻',
  peak: '✦',
  breakdown: '◐',
  outro: '↘',
};

export function SetMap({ plan, playhead, eyebrow, title, deckLabel }: Props) {
  const curve = useMemo(() => {
    const out = plan.energyCurve;
    return out.length ? out : [0.3, 0.3];
  }, [plan.energyCurve]);

  const points = useMemo(() => {
    const w = 1000;
    const h = 120;
    const coords = curve.map((v, i) => `${(i / Math.max(1, curve.length - 1)) * w},${h - v * (h - 12) - 4}`);
    return { line: 'M ' + coords.join(' L '), area: `M 0,${h} L ${coords.join(' L ')} L ${w},${h} Z` };
  }, [curve]);

  return (
    <div className="setmap">
      <div className="setmap-head">
        <div>
          <p className="setmap-eyebrow">{eyebrow ?? 'Beatmap · phase-locked 2-deck phrasing'}</p>
          <h3 className="setmap-title">{title ?? 'Your set, mapped out'}</h3>
        </div>
        <div className="setmap-legend">
          <span><i className="dot-intro" /> Intro</span>
          <span><i className="dot-blend" /> EQ blend / bass swap</span>
          <span><i className="dot-peak" /> Peak / drops</span>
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
          <path d={points.area} fill="url(#energyFill)" />
          <path d={points.line} fill="none" stroke="#a3ff12" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          {plan.events.map((ev, i) => {
            const x = (ev.at / Math.max(0.01, plan.totalDuration)) * 1000;
            const color = EVENT_COLORS[ev.kind];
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
        {plan.events.map((ev, i) => {
          const color = EVENT_COLORS[ev.kind];
          return (
            <div
              className={`part-card part-${ev.kind}`}
              key={i}
              style={{ borderColor: `${color}44` }}
              title={`${ev.label} — ${ev.detail}`}
            >
              <span className="part-icon" style={{ color, background: `${color}1a` }}>{EVENT_ICONS[ev.kind]}</span>
              <div className="part-text">
                <span className="part-label" title={ev.label}>{ev.label}</span>
                <span className="part-desc">{ev.detail} · {formatTime(ev.at)}</span>
              </div>
              <span className="part-count" title={`${ev.activeCount} simultaneous decks`}>{ev.activeCount}×</span>
            </div>
          );
        })}
      </div>
      <p className="setmap-footnote">
        {plan.events.length} {deckLabel ? 'mashup cues' : 'mix events'} · max {plan.maxSimultaneous} {deckLabel ?? 'decks'} overlapping on the beat-locked grid
      </p>
    </div>
  );
}
