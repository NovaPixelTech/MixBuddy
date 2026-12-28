import { useRef, useState } from 'react';
import { clamp } from '../lib/audio';

type Props = {
  envelope: number[];
  onChange: (envelope: number[]) => void;
  playheadRatio?: number | null;
  color: string;
  label?: string;
};

const WIDTH = 260;
const HEIGHT = 56;
const X = (ratio: number) => ratio * WIDTH;
const Y = (level: number) => (1 - clamp(level, 0, 1)) * HEIGHT;

/** Drawable per-block volume curve. Drag across the canvas to reshape gain in
 *  real time while the arrangement is playing; double-click resets to flat. */
export function VolumeCurveEditor({
  envelope,
  onChange,
  playheadRatio = null,
  color,
  label = 'Volume curve',
}: Props) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const count = envelope.length;

  const positionFromEvent = (event: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const level = clamp(1 - (event.clientY - rect.top) / rect.height, 0, 1);
    return { index: Math.round(ratio * (count - 1)), level, ratio };
  };

  const paint = (index: number, level: number) => {
    const next = envelope.slice();
    next[index] = Math.round(clamp(level, 0, 1) * 1000) / 1000;
    onChange(next);
  };

  const handlePointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const pos = positionFromEvent(event);
    if (!pos) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    paint(pos.index, pos.level);
  };

  const handlePointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!dragging) return;
    event.stopPropagation();
    const pos = positionFromEvent(event);
    if (pos) paint(pos.index, pos.level);
  };

  const handlePointerUp = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!dragging) return;
    event.stopPropagation();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* capture already released */
    }
    setDragging(false);
  };

  const handleDoubleClick = (event: React.MouseEvent<SVGSVGElement>) => {
    event.stopPropagation();
    onChange(envelope.map(() => 0.9));
  };

  const handleKeyDown = (event: React.KeyboardEvent<SVGSVGElement>) => {
    const index = playheadRatio !== null
      ? Math.round(playheadRatio * (count - 1)) : Math.floor(count / 2);
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? 0.05 : -0.05;
      paint(index, envelope[index] + delta);
    }
  };

  const points = envelope
    .map((level, i) => `${X(i / (count - 1)).toFixed(1)},${Y(level).toFixed(1)}`)
    .join(' ');
  const area = `0,${HEIGHT} ${points} ${WIDTH},${HEIGHT}`;
  const avg = envelope.reduce((sum, level) => sum + level, 0) / Math.max(1, count);
  const liveLevel = playheadRatio !== null
    ? Math.round(envelope[Math.round(clamp(playheadRatio, 0, 1) * (count - 1))] * 100)
    : Math.round(avg * 100);

  return (
    <div className="curve-editor">
      <div className="curve-editor-head">
        <span>Volume curve</span>
        <small>{playheadRatio !== null ? `Now ${liveLevel}%` : `Avg ${liveLevel}%`}</small>
      </div>
      <svg
        ref={svgRef}
        className={`curve-svg ${dragging ? 'dragging' : ''}`}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="group"
        tabIndex={0}
        aria-label={`${label}: drag to shape live volume`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
      >
        <rect x={0} y={0} width={WIDTH} height={HEIGHT} className="curve-bg" />
        {[0.25, 0.5, 0.75].map((line) => (
          <line key={line} x1={0} x2={WIDTH} y1={Y(line)} y2={Y(line)} className="curve-grid" />
        ))}
        <polygon points={area} fill={color} fillOpacity={0.18} />
        <polyline points={points} fill="none" stroke={color} strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />
        {envelope.map((level, i) => (
          <circle
            key={i}
            cx={X(i / (count - 1))}
            cy={Y(level)}
            r={dragging ? 3.2 : 2.1}
            className="curve-point"
            fill={color}
          />
        ))}
        {playheadRatio !== null && (
          <line
            x1={X(clamp(playheadRatio, 0, 1))}
            x2={X(clamp(playheadRatio, 0, 1))}
            y1={0}
            y2={HEIGHT}
            className="curve-playhead"
          />
        )}
      </svg>
    </div>
  );
}
