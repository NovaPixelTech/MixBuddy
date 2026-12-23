import MusicTempo from 'music-tempo';
import { Mp3Encoder } from '@breezystack/lamejs';
import type {
  EqBand,
  MixEvent,
  MixLayer,
  MixPlan,
  MixSettings,
  Track,
  TrackAnalysis,
} from '../types';
import { detectKeyAndBands, harmonicShift } from './key';
import type { MusicalKey } from './key';
import { stretchBuffer } from './stretch';

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function fileDisplayName(name: string): string {
  return name.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
}

export function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

export function makeIdColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = id.charCodeAt(i) + ((hash << 5) - hash);
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue} 85% 62%)`;
}

export async function decodeFile(file: File): Promise<AudioBuffer> {
  const Ctx = window.AudioContext || (window as any).webkitAudioContext;
  const ctx = new Ctx();
  try {
    const arrayBuffer = await file.arrayBuffer();
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** Full beatmap, key/chroma, spectral bands and mood analysis — entirely on-device. */
export function analyzeBuffer(buffer: AudioBuffer): TrackAnalysis {
  const duration = buffer.duration;
  const sampleRate = buffer.sampleRate;
  const channels = buffer.numberOfChannels;
  const length = buffer.length;

  const mono = new Float32Array(length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < length; i++) mono[i] += data[i] / channels;
  }

  // Tempo (decimate to ~22kHz to preserve MusicTempo's 100fps frame model)
  let bpm = 120;
  try {
    const step = Math.max(1, Math.round(sampleRate / 22050));
    const effRate = sampleRate / step;
    const hopSize = Math.round(effRate / 100);
    const fps = effRate / hopSize;
    const down = new Float32Array(Math.ceil(length / step));
    for (let i = 0, j = 0; i < length; i += step, j++) down[j] = mono[i];
    const mt = new (MusicTempo as any)(down, { bufferSize: 1024, hopSize });
    const raw = (60 * fps) / (Number(mt.beatInterval) || 60 / (Number(mt.tempo) || 120));
    bpm = raw;
    while (bpm < 80) bpm *= 2;
    while (bpm > 170) bpm /= 2;
    bpm = Math.round(bpm * 10) / 10;
  } catch {
    bpm = estimateBpmFromEnergy(mono, sampleRate);
  }

  // Onset / energy envelope (50ms hop)
  const hop = Math.max(64, Math.floor(sampleRate * 0.05));
  const hopSec = hop / sampleRate;
  const frames = Math.max(1, Math.floor(length / hop));
  const rms = new Float32Array(frames);
  const onset = new Float32Array(frames);
  let zeroCrossings = 0;
  let sampled = 0;

  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    const end = Math.min(start + hop, length);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const v = mono[i];
      sum += v * v;
      if (i > 0 && ((v >= 0 && mono[i - 1] < 0) || (v < 0 && mono[i - 1] >= 0))) zeroCrossings++;
      sampled++;
    }
    rms[f] = Math.sqrt(sum / (end - start || 1));
    onset[f] = f > 0 ? Math.max(0, rms[f] - rms[f - 1]) : 0;
  }

  // Beat phase aligned with onsets
  const period = 60 / bpm;
  let bestPhase = 0;
  let bestScore = -Infinity;
  for (let s = 0; s < 40; s++) {
    const cand = (s / 40) * period;
    let score = 0;
    for (let t = cand; t < duration; t += period) {
      const idx = Math.min(frames - 1, Math.floor(t / hopSec));
      score += onset[idx] + rms[idx] * 0.25;
    }
    if (score > bestScore) { bestScore = score; bestPhase = cand; }
  }

  const beatTimes: number[] = [];
  for (let t = bestPhase; t < duration; t += period) beatTimes.push(Math.round(t * 1000) / 1000);

  // 64-bucket energy curve
  const buckets = 64;
  const rawCurve = new Float32Array(buckets);
  const framesPerBucket = frames / buckets;
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * framesPerBucket);
    const to = Math.min(frames, Math.floor((b + 1) * framesPerBucket));
    let sum = 0;
    for (let f = from; f < to; f++) sum += rms[f];
    rawCurve[b] = sum / Math.max(1, to - from);
  }
  let curveMax = 0;
  for (let b = 0; b < buckets; b++) curveMax = Math.max(curveMax, rawCurve[b]);
  const energyCurve = Array.from(rawCurve, (v) => (curveMax > 0 ? clamp(v / curveMax, 0, 1) : 0));

  const avgRms = rms.reduce((a, b) => a + b, 0) / (frames || 1);
  const energy = clamp((avgRms - 0.01) / 0.22, 0, 1);
  const zcRate = sampled ? zeroCrossings / sampled : 0;
  const brightness = clamp((zcRate - 0.01) / 0.18, 0, 1);

  const smoothed = energyCurve.map((_, i) => {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(buckets - 1, i + 2); j++) { s += energyCurve[j]; c++; }
    return s / c;
  });
  let dropBucket = Math.floor(buckets * 0.35);
  let bestDelta = -Infinity;
  for (let b = 2; b < buckets - 2; b++) {
    const delta = smoothed[b] - smoothed[b - 2];
    if (delta > bestDelta) { bestDelta = delta; dropBucket = b; }
  }
  const dropAt = (dropBucket / buckets) * duration;
  const peak = Math.max(...smoothed, 0.01);
  let introEnd = duration * 0.15;
  for (let b = 0; b < buckets; b++) {
    if (smoothed[b] >= peak * 0.65) { introEnd = (b / buckets) * duration; break; }
  }
  let outroStart = duration * 0.85;
  for (let b = buckets - 1; b >= 0; b--) {
    if (smoothed[b] >= peak * 0.65) { outroStart = (b / buckets) * duration; break; }
  }

  const { key, bands, bandCurve } = detectKeyAndBands(mono, sampleRate, buckets);

  return {
    bpm,
    energy,
    brightness,
    duration,
    mood: describeMood(energy, brightness, bpm),
    key,
    bands,
    beatMap: {
      bpm,
      phase: Math.round(bestPhase * 1000) / 1000,
      beatTimes,
      energyCurve,
      lowCurve: bandCurve.low,
      highCurve: bandCurve.high,
      dropAt: Math.round(dropAt * 10) / 10,
      introEnd: Math.round(introEnd * 10) / 10,
      outroStart: Math.round(outroStart * 10) / 10,
    },
  };
}

function describeMood(energy: number, brightness: number, bpm: number): string {
  if (energy < 0.35 && brightness < 0.4) return 'Deep & mellow';
  if (energy < 0.45) return 'Warm & laid-back';
  if (brightness > 0.55 && energy > 0.7) return 'Euphoric & bright';
  if (bpm > 128 && energy > 0.6) return 'Driving club';
  if (brightness < 0.35) return 'Dark & bassy';
  return 'Groovy & upbeat';
}

function estimateBpmFromEnergy(mono: Float32Array, sampleRate: number): number {
  const hop = Math.floor(sampleRate * 0.05);
  const energies: number[] = [];
  for (let i = 0; i < mono.length; i += hop) {
    let sum = 0;
    const end = Math.min(i + hop, mono.length);
    for (let j = i; j < end; j++) sum += mono[j] * mono[j];
    energies.push(sum / (end - i));
  }
  const minLag = Math.floor((60 / 170) * 20);
  const maxLag = Math.floor((60 / 80) * 20);
  let bestLag = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= Math.min(maxLag, Math.floor(energies.length / 2)); lag++) {
    let score = 0;
    for (let i = 0; i < energies.length - lag; i++) score += energies[i] * energies[i + lag];
    if (score > bestScore) { bestScore = score; bestLag = lag; }
  }
  return Math.round(clamp(60 / (bestLag * 0.05), 80, 170) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Harmonic + multi-deck layered mix planner
// ---------------------------------------------------------------------------
type PreparedInfo = {
  track: Track;
  alpha: number; // WSOLA tempo stretch
  rate: number; // playbackRate for key transposition
  semitones: number;
  duration: number; // prepared buffer duration
  u0: number; // first beat in prepared buffer time
  pu: number; // beat period in prepared buffer time
  bandEnergy: (u: number, band: 'energy' | 'low' | 'high') => number;
};

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 120;
}

function chooseTargetKey(ready: Track[], mode: MixSettings['keyMode'], style: MixSettings['style']): MusicalKey | null {
  if (mode === 'off') return null;
  if (mode === 'first') return ready[0]?.analysis?.key ?? null;

  // Pick the key cluster center that minimizes total transposition distance,
  // gently preferring the style's typical mood (minor for club/peak).
  let best: MusicalKey | null = null;
  let bestCost = Infinity;
  for (const candidate of ready) {
    const k = candidate.analysis!.key;
    let cost = 0;
    for (const t of ready) {
      cost += Math.abs(harmonicShift(t.analysis!.key, k)) * (0.6 + t.analysis!.energy);
    }
    if ((style === 'club' || style === 'peak') && k.mode === 'minor') cost -= 1.2;
    if (style === 'harmonic' && k.mode === 'major') cost -= 0.6;
    if (cost < bestCost) { bestCost = cost; best = k; }
  }
  return best ? { ...best, confidence: 1 } : null;
}

function createPreparedInfos(ready: Track[], settings: MixSettings): {
  infos: PreparedInfo[];
  targetBpm: number;
  targetKey: MusicalKey | null;
  keyShifts: Record<string, number>;
  stretchAlphas: Record<string, number>;
} {
  const targetKey = chooseTargetKey(ready, settings.keyMode, settings.style);
  const ALPHA_MIN = 0.72;
  const ALPHA_MAX = 1.38;
  const semitones = ready.map((t) => targetKey ? harmonicShift(t.analysis!.key, targetKey) : 0);
  const rateOf = (i: number) => Math.pow(2, semitones[i] / 12);

  // Find a common tempo within the WSOLA quality window for every deck.
  // If the imported tempo spread is extreme, relax a semitone on the most
  // constraining track so every deck still locks to the exact same beat grid.
  const desiredBpm = clamp(
    median(ready.map((t, i) => t.analysis!.bpm * rateOf(i))) + (settings.style === 'peak' ? 2 : 0),
    85, 155,
  );
  let targetBpm = desiredBpm;
  for (let attempt = 0; attempt <= 6 * ready.length; attempt++) {
    const lows = ready.map((t, i) => t.analysis!.bpm * rateOf(i) * ALPHA_MIN);
    const highs = ready.map((t, i) => t.analysis!.bpm * rateOf(i) * ALPHA_MAX);
    const lo = Math.max(...lows);
    const hi = Math.min(...highs);
    if (lo <= hi) { targetBpm = clamp(desiredBpm, lo, hi); break; }
    let worst = 0;
    for (let i = 1; i < semitones.length; i++) if (Math.abs(semitones[i]) > Math.abs(semitones[worst])) worst = i;
    if (semitones[worst] === 0) break;
    semitones[worst] -= Math.sign(semitones[worst]);
    targetBpm = clamp(desiredBpm, lo, hi);
  }
  targetBpm = Math.round(targetBpm * 10) / 10;
  const keyShifts: Record<string, number> = {};
  const stretchAlphas: Record<string, number> = {};

  const infos = ready.map((t, i) => {
    const a = t.analysis!;
    const shift = semitones[i];
    const rate = rateOf(i);
    const alpha = clamp(targetBpm / (a.bpm * rate), ALPHA_MIN, ALPHA_MAX);
    const duration = a.duration / alpha;
    const u0 = a.beatMap.phase / alpha;
    const pu = (60 / targetBpm) * rate; // beat period in stretched buffer time
    keyShifts[t.id] = shift;
    stretchAlphas[t.id] = Math.round(alpha * 10000) / 10000;

    const sample = (arr: number[], u: number) => {
      const idx = clamp(Math.floor((u / Math.max(0.01, duration)) * arr.length), 0, arr.length - 1);
      return arr[idx] ?? 0.5;
    };
    return {
      track: t,
      alpha,
      rate,
      semitones: shift,
      duration,
      u0,
      pu,
      bandEnergy: (u: number, band: 'energy' | 'low' | 'high') => sample(
        band === 'low' ? a.beatMap.lowCurve : band === 'high' ? a.beatMap.highCurve : a.beatMap.energyCurve,
        u,
      ),
    };
  });

  return { infos, targetBpm, targetKey, keyShifts, stretchAlphas };
}

function energyArc(pos: number, style: MixSettings['style']): number {
  const p = clamp(pos, 0, 1);
  switch (style) {
    case 'peak':
      return clamp(0.65 + 0.35 * Math.sin(Math.min(1, p * 1.5) * Math.PI / 2) - 0.1 * Math.max(0, (p - 0.8) / 0.2), 0.2, 1);
    case 'progressive': {
      const base = 0.18 + 0.78 * Math.pow(p, 1.25);
      const breakdown = 0.42 * Math.exp(-Math.pow((p - 0.46) / 0.085, 2));
      return clamp(base - breakdown - (p > 0.92 ? (p - 0.92) * 2 : 0), 0.15, 1);
    }
    case 'harmonic':
      return clamp(0.35 + 0.42 * Math.sin(p * Math.PI) + 0.08 * Math.sin(p * Math.PI * 4), 0.2, 1);
    case 'smooth':
      return 0.28 + 0.38 * Math.sin(p * Math.PI);
    case 'club':
    default: {
      const peak = 0.7;
      const rise = p <= peak ? 0.2 + 0.8 * (p / peak) : 1 - 0.35 * ((p - peak) / (1 - peak));
      return clamp(rise, 0.15, 1);
    }
  }
}

function pickInPoint(info: PreparedInfo, targetEnergy: number, avoid: number[], preference: number): number {
  const period = info.pu;
  const minPlay = Math.min(info.duration * 0.45, 60);
  const maxStart = Math.max(info.u0, info.duration - minPlay);
  let bestU = info.u0;
  let bestScore = -Infinity;

  const steps = Math.min(160, Math.max(12, Math.floor((maxStart - info.u0) / (period * 4))));
  for (let k = 0; k <= steps; k++) {
    const u = info.u0 + (k / steps) * (maxStart - info.u0);
    const snapped = info.u0 + Math.round((u - info.u0) / period) * period;
    if (snapped > maxStart) continue;
    const e = info.bandEnergy(snapped, 'energy');
    let score = 1.6 - Math.abs(e - targetEnergy) * 2.2;
    if (targetEnergy > 0.72) {
      const dropU = (info.track.analysis!.beatMap.dropAt / info.track.analysis!.duration) * info.duration;
      score += 0.45 * Math.exp(-Math.pow((snapped - dropU) / (info.duration * 0.12), 2));
    }
    for (const a of avoid) score -= 0.65 * Math.exp(-Math.pow((snapped - a) / (info.duration * 0.09), 2));
    score -= 0.18 * Math.abs(snapped - preference) / Math.max(1, info.duration);
    if (score > bestScore) { bestScore = score; bestU = snapped; }
  }
  return bestU;
}

type DeckState = {
  startAt: number; // mix time where this deck run began (on the global beat grid)
  inAt: number; // source position in the prepared buffer at startAt
  startedSection: number;
  band: EqBand;
};

function sourceAt(info: PreparedInfo, st: DeckState, mixTime: number): number {
  return st.inAt + (mixTime - st.startAt) * info.rate;
}

/** Chooses an in-point whose beats land exactly on the global mix beat grid. */
function snapInAtToGrid(info: PreparedInfo, startAt: number, desiredInAt: number, beatPeriod: number): number {
  const m = Math.round((startAt - (desiredInAt - info.u0) / info.rate) / beatPeriod);
  let inAt = info.u0 + info.rate * (startAt - m * beatPeriod);
  while (inAt < info.u0 && inAt + info.pu < info.duration) inAt += info.pu;
  return clamp(inAt, 0, Math.max(0, info.duration - 0.1));
}

/**
 * Builds a professional, multi-deck layered DJ mix plan:
 * - All tracks are harmonically transposed to a common key/scale and tempo-locked
 * - 2..4 tracks play in parallel on one beat grid with EQ band separation
 * - Energy-aware entries/exits, deck rotations, bass swaps, drops and breakdowns
 *   create many mix events (typically 12-30 for a 3-track set)
 */
export function buildLayeredMixPlan(tracks: Track[], settings: MixSettings): MixPlan {
  const ready = tracks.filter((t) => t.analysis && t.buffer);
  const empty: MixPlan = {
    layers: [], events: [], totalDuration: 0, targetBpm: 120, targetKey: null,
    keyShifts: {}, stretchAlphas: {}, energyCurve: [], maxSimultaneous: 0,
    transitionBeats: 8, layerCount: 0,
  };
  if (ready.length === 0) return empty;

  const { infos, targetBpm, targetKey, keyShifts, stretchAlphas } = createPreparedInfos(ready, settings);
  const N = infos.length;
  const P = 60 / targetBpm;
  const sectionBeats = settings.style === 'smooth' ? 48 : 32;
  const sectionDur = sectionBeats * P;
  const transitionBeats = settings.style === 'smooth' ? 16 : settings.style === 'progressive' ? 12 : 8;
  const fadeDur = Math.min(sectionDur * 0.42, transitionBeats * P);
  const seam = 0.08;
  const crossStart = (s: number) => Math.max(0, s * sectionDur - fadeDur / 2);
  const crossEnd = (s: number) => Math.min(sectionDur * 40, crossStart(s) + fadeDur);

  const sections = clamp(Math.round((settings.targetMinutes * 60) / sectionDur), 8, 36);
  const totalDuration = sections * sectionDur;
  const maxLayers = Math.min(N, settings.density === 'light' ? 2 : settings.density === 'balanced' ? 3 : 4);
  const arcOf = (s: number) => energyArc(s / (sections - 1), settings.style);
  const desiredCount = (s: number) => {
    if (s === 0 || s >= sections - 1) return 1;
    const arc = arcOf(s);
    if (arc < 0.34) return Math.max(1, Math.min(2, maxLayers - 1));
    return clamp(1 + Math.round(arc * (maxLayers - 1)), 1, maxLayers);
  };

  // ---- Pass 1: arrange decks, entry points and EQ bands section by section ----
  const states: Array<Map<number, DeckState>> = [];
  const events: MixEvent[] = [];
  const lastRemoved = new Map<number, number>();
  const usedPoints = new Map<number, number[]>();
  const bandHistory = new Map<number, EqBand>();
  const energyCurve: number[] = [];
  let maxSimultaneous = 1;
  let lastBassSwap = 0;
  let lastChange = -10;

  for (let s = 0; s < sections; s++) {
    const arc = arcOf(s);
    const isFirst = s === 0;
    const isLast = s >= sections - 1;
    const targetCount = desiredCount(s);
    const prev = states[s - 1] ?? new Map<number, DeckState>();
    const active = new Map<number, DeckState>();
    const exhausted = new Set<number>();
    for (const [idx, st] of prev) {
      active.set(idx, { ...st });
      if (sourceAt(infos[idx], st, (s + 1) * sectionDur) > infos[idx].duration - 0.5) exhausted.add(idx);
    }
    const changes: string[] = [];

    // Remove exhausted or lowest-priority decks when shrinking (or all but one for outro)
    let removeCount = isFirst ? 0 : isLast ? active.size - 1 : Math.max(0, active.size - targetCount);
    removeCount = Math.max(removeCount, exhausted.size);
    if (removeCount > 0) {
      const ranked = Array.from(active.entries()).map(([idx, st]) => {
        if (exhausted.has(idx)) return { idx, prio: -1e9 };
        const u = sourceAt(infos[idx], st, s * sectionDur);
        const e = infos[idx].bandEnergy(Math.max(0, u), 'energy');
        return { idx, prio: e * 1.2 + (s - st.startedSection) * 0.12 + (st.band === 'bass' ? 0.15 : 0) };
      }).sort((a, b) => a.prio - b.prio);
      for (let r = 0; r < removeCount; r++) {
        active.delete(ranked[r].idx);
        lastRemoved.set(ranked[r].idx, s);
        changes.push('out');
      }
    }

    // Add energy-matched decks, beat-locked to the global grid
    let guard = 0;
    while (!isLast && active.size < targetCount && guard++ < N) {
      const pool = infos.map((info, idx) => ({ info, idx })).filter(({ idx }) => !active.has(idx));
      if (!pool.length) break;
      let best: { info: PreparedInfo; idx: number; u: number } | null = null;
      let bestScore = -Infinity;
      for (const c of pool) {
        const prefer = c.info.duration * (0.12 + 0.55 * arc);
        const u = pickInPoint(c.info, arc, usedPoints.get(c.idx) ?? [], prefer);
        const e = c.info.bandEnergy(u, 'energy');
        let score = 2 - Math.abs(e - arc) * 2;
        score += 0.35 * Math.exp(-(s - (lastRemoved.get(c.idx) ?? -10)) / 8);
        if (active.size > 0) {
          const lowDominance = Array.from(active.values()).filter((a) => a.band === 'bass').length;
          const b = c.info.track.analysis!.bands;
          score += lowDominance === 0 ? b.low * 1.2 : b.high * 0.6;
        }
        score -= 0.12 * Math.abs(c.info.semitones);
        if (score > bestScore) { bestScore = score; best = { info: c.info, idx: c.idx, u }; }
      }
      if (!best) break;
      const startAt = crossStart(s);
      const inAt = snapInAtToGrid(best.info, startAt, best.u, P);
      usedPoints.set(best.idx, [...(usedPoints.get(best.idx) ?? []), inAt]);
      active.set(best.idx, { startAt, inAt, startedSection: s, band: 'full' });
      changes.push('in');
    }

    // Rotate a deck occasionally so every track plays multiple times across the set
    if (!isFirst && !isLast && active.size >= 2 && active.size === targetCount && s - lastChange >= 4 && s % 6 === 0) {
      const inactive = infos.map((_, idx) => idx).filter((idx) => !active.has(idx));
      if (inactive.length) {
        const oldest = Array.from(active.entries()).sort((a, b) => a[1].startedSection - b[1].startedSection)[0];
        if (s - oldest[1].startedSection >= 4) {
          active.delete(oldest[0]);
          lastRemoved.set(oldest[0], s);
          const idx = inactive[0];
          const info = infos[idx];
          const u = pickInPoint(info, arc, usedPoints.get(idx) ?? [], info.duration * arc);
          const startAt = crossStart(s);
          const inAt = snapInAtToGrid(info, startAt, u, P);
          usedPoints.set(idx, [...(usedPoints.get(idx) ?? []), inAt]);
          active.set(idx, { startAt, inAt, startedSection: s, band: 'mid' });
          changes.push('swap');
        }
      }
    }

    // Assign EQ bands: one bass deck + mid/high decks, rotating the bass regularly
    const entries = Array.from(active.entries());
    if (entries.length) {
      const shouldSwapBass = !isFirst && !isLast && entries.length >= 2 && s - lastBassSwap >= 3;
      let bassIdx = entries[0][0];
      if (shouldSwapBass) {
        const candidates = entries.filter(([idx]) => bandHistory.get(idx) !== 'bass');
        if (candidates.length) {
          bassIdx = candidates.sort((a, b) =>
            infos[b[0]].bandEnergy(sourceAt(infos[b[0]], b[1], s * sectionDur), 'low') -
            infos[a[0]].bandEnergy(sourceAt(infos[a[0]], a[1], s * sectionDur), 'low'),
          )[0][0];
          lastBassSwap = s;
        } else {
          bassIdx = entries[(Math.floor(s / 3) + 1) % entries.length][0];
          lastBassSwap = s;
        }
        changes.push('bass');
      } else if (!entries.some(([idx]) => bandHistory.get(idx) === 'bass')) {
        bassIdx = entries.sort((a, b) =>
          infos[b[0]].track.analysis!.bands.low - infos[a[0]].track.analysis!.bands.low)[0][0];
      } else {
        bassIdx = entries.find(([idx]) => bandHistory.get(idx) === 'bass')?.[0] ?? bassIdx;
      }

      const others = entries.map(([idx]) => idx).filter((idx) => idx !== bassIdx);
      const bandFor: Record<number, EqBand> = {};
      if (entries.length === 1) bandFor[bassIdx] = 'full';
      else {
        bandFor[bassIdx] = 'bass';
        others.forEach((idx, i) => { bandFor[idx] = i === 0 ? 'mid' : 'high'; });
      }
      for (const [idx, st] of entries) {
        st.band = bandFor[idx];
        bandHistory.set(idx, bandFor[idx]);
      }
    }

    maxSimultaneous = Math.max(maxSimultaneous, active.size);
    states.push(active);
    const activeInfos = entries.map(([idx]) => infos[idx].track);
    const activeNames = activeInfos.map((t) => t.name);
    const beatNum = s * sectionBeats + 1;
    const at = crossStart(s);

    if (isFirst) {
      events.push({
        kind: 'intro', at: 0, section: s, activeCount: 1, trackIds: activeInfos.map((x) => x.id),
        label: `Intro · ${activeInfos[0]?.name ?? ''}`,
        detail: `${formatTime(settings.introSeconds)} filter open · ${targetKey?.name ?? 'natural key'}`,
      });
    } else if (isLast) {
      events.push({
        kind: 'outro', at, section: s, activeCount: active.size, trackIds: activeInfos.map((x) => x.id),
        label: `Outro · ${activeInfos[0]?.name ?? ''}`,
        detail: `${formatTime(settings.outroSeconds)} filter close · beat ${beatNum}`,
      });
    } else if (active.size >= 3 && arc > 0.75 && s - lastChange >= 2) {
      events.push({
        kind: 'peak', at, section: s, activeCount: active.size, trackIds: activeInfos.map((x) => x.id),
        label: `${active.size}-deck peak · ${activeNames.join(' + ')}`,
        detail: `EQ-separated · locked at ${targetBpm} BPM · beat ${beatNum}`,
      });
      lastChange = s;
    } else if (arc < 0.34 && changes.includes('out')) {
      events.push({
        kind: 'breakdown', at, section: s, activeCount: active.size, trackIds: activeInfos.map((x) => x.id),
        label: `Breakdown · ${activeNames.join(' + ')}`,
        detail: `Stripped to ${active.size} layer${active.size > 1 ? 's' : ''} · beat ${beatNum}`,
      });
      lastChange = s;
    } else if (changes.includes('bass')) {
      const bassIdx = entries.find(([idx]) => bandHistory.get(idx) === 'bass')?.[0];
      const bass = bassIdx !== undefined ? infos[bassIdx].track : undefined;
      events.push({
        kind: 'bass-swap', at, section: s, activeCount: active.size, trackIds: activeInfos.map((x) => x.id),
        label: `Bass swap → ${bass?.name ?? ''}`,
        detail: `${active.size} decks playing · beat ${beatNum}`,
      });
      lastChange = s;
    } else if (changes.length) {
      const added = entries.filter(([, st]) => st.startedSection === s).map(([idx]) => infos[idx].track.name);
      events.push({
        kind: active.size >= 3 ? 'peak' : 'layer-in', at, section: s,
        activeCount: active.size, trackIds: activeInfos.map((x) => x.id),
        label: added.length ? `${added.join(' + ')} enters` : active.size >= 2 ? `${active.size} decks in sync` : activeNames[0] ?? 'Mix',
        detail: `${active.size} simultaneous · ${targetKey ? `${targetKey.camelot} harmonic lock` : 'natural key'} · beat ${beatNum}`,
      });
      lastChange = s;
    }

    energyCurve.push(activeInfos.length
      ? clamp(activeInfos.reduce((acc, t) => acc + t.analysis!.energy, 0) / activeInfos.length * 0.4 + arc * 0.6, 0.05, 1)
      : 0.05);
  }

  // ---- Pass 2: emit one continuous audio layer per deck run ----
  const layers: MixLayer[] = [];
  const runs: Array<{ idx: number; sA: number; sB: number; band: EqBand }> = [];
  for (let idx = 0; idx < N; idx++) {
    let sA = -1;
    let band: EqBand = 'full';
    for (let s = 0; s <= sections; s++) {
      const st = s < sections ? states[s].get(idx) : undefined;
      if (st && sA >= 0 && st.band === band) continue;
      if (sA >= 0) runs.push({ idx, sA, sB: s - 1, band });
      sA = st ? s : -1;
      band = st?.band ?? 'full';
    }
  }

  for (const run of runs) {
    const { idx, sA, sB, band } = run;
    const st = states[sA].get(idx)!;
    const info = infos[idx];
    const added = sA === 0 || !states[sA - 1].has(idx);
    const removed = sB === sections - 1 || !states[sB + 1].has(idx);
    const startAt = sA === 0 ? 0 : crossStart(sA);
    const endAt = sB === sections - 1 ? totalDuration : removed ? crossEnd(sB + 1) : crossStart(sB + 1) + seam;
    const sourceInAt = clamp(sourceAt(info, st, startAt), 0, Math.max(0, info.duration - 0.1));
    const sourcePlay = Math.min((endAt - startAt) * info.rate, info.duration - sourceInAt);
    if (sourcePlay < 1) continue;
    const finalEndAt = startAt + sourcePlay / info.rate;
    const dur = finalEndAt - startAt;
    const prevBand = sA > 0 ? states[sA - 1].get(idx)?.band : undefined;
    const nextBand = sB + 1 < sections ? states[sB + 1].get(idx)?.band : undefined;

    layers.push({
      id: `d${idx}-s${sA}-${sB}`,
      trackId: info.track.id,
      startAt,
      endAt: finalEndAt,
      inAt: sourceInAt,
      rate: info.rate,
      band,
      gain: gainForCount(states[sA].size),
      fadeIn: sA === 0 ? Math.min(settings.introSeconds, dur * 0.4) : added ? Math.min(fadeDur, dur * 0.45) : Math.min(seam, dur * 0.2),
      fadeOut: sB === sections - 1 ? Math.min(settings.outroSeconds, dur * 0.4) : removed ? Math.min(fadeDur, dur * 0.45) : Math.min(seam, dur * 0.2),
      introSweep: sA === 0,
      outroSweep: sB === sections - 1,
      bassSwapIn: band === 'bass' && prevBand !== 'bass',
      bassSwapOut: band === 'bass' && nextBand !== 'bass',
    });
  }

  return {
    layers,
    events,
    totalDuration,
    targetBpm,
    targetKey,
    keyShifts,
    stretchAlphas,
    energyCurve,
    maxSimultaneous,
    transitionBeats,
    layerCount: N,
  };
}

function gainForCount(count: number): number {
  if (count <= 1) return 0.95;
  if (count === 2) return 0.78;
  if (count === 3) return 0.64;
  return 0.56;
}

// ---------------------------------------------------------------------------
// Offline render with EQ band isolation + harmonic pitch shift
// ---------------------------------------------------------------------------

export async function renderLayeredMix(
  tracks: Track[],
  plan: MixPlan,
  onProgress?: (p: number) => void,
): Promise<AudioBuffer> {
  const sampleRate = 44100;
  const length = Math.ceil((plan.totalDuration + 2) * sampleRate);
  const offline = new OfflineAudioContext(2, length, sampleRate);

  const master = offline.createDynamicsCompressor();
  master.threshold.value = -8;
  master.knee.value = 14;
  master.ratio.value = 3.5;
  master.attack.value = 0.006;
  master.release.value = 0.16;
  const makeup = offline.createGain();
  makeup.gain.value = 1.1;
  master.connect(makeup);
  makeup.connect(offline.destination);

  const trackMap = new Map(tracks.map((t) => [t.id, t]));
  const preparedCache = new Map<string, AudioBuffer>();

  const getPrepared = async (trackId: string): Promise<AudioBuffer | null> => {
    if (preparedCache.has(trackId)) return preparedCache.get(trackId)!;
    const t = trackMap.get(trackId);
    if (!t?.buffer) return null;
    const alpha = plan.stretchAlphas[trackId] ?? 1;
    const buf = Math.abs(alpha - 1) < 0.002 ? t.buffer : await stretchBuffer(t.buffer, alpha);
    preparedCache.set(trackId, buf);
    return buf;
  };

  for (let i = 0; i < plan.layers.length; i++) {
    const layer = plan.layers[i];
    const buffer = await getPrepared(layer.trackId);
    if (!buffer) continue;

    const source = offline.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = layer.rate;

    const lowpass = offline.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.Q.value = 0.7;

    const highpass = offline.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.Q.value = 0.7;

    const gain = offline.createGain();
    source.connect(lowpass);
    lowpass.connect(highpass);
    highpass.connect(gain);
    gain.connect(master);

    const start = Math.max(0, layer.startAt);
    const playSource = Math.max(0.1, Math.min(layer.endAt - layer.startAt, buffer.duration - layer.inAt) * layer.rate);
    const dur = playSource / layer.rate;
    const fadeIn = Math.min(layer.fadeIn, dur * 0.45);
    const fadeOut = Math.min(layer.fadeOut, dur * 0.45);
    const beat = 60 / Math.max(60, plan.targetBpm);

    scheduleEqualPower(gain.gain, start, fadeIn, 'in', layer.gain);
    scheduleEqualPower(gain.gain, start + dur - fadeOut, fadeOut, 'out', layer.gain);

    const bandTargets: Record<EqBand, { hp: number; lp: number }> = {
      full: { hp: 20, lp: 20000 },
      bass: { hp: 20, lp: 220 },
      mid: { hp: 190, lp: 3400 },
      high: { hp: 1900, lp: 18000 },
    };
    const target = bandTargets[layer.band];
    let lp0 = target.lp;
    let hp0 = target.hp;
    if (layer.introSweep) lp0 = 650;
    else if (layer.bassSwapIn) lp0 = 14000;
    else if (fadeIn > 0.2 && target.hp > 20) hp0 = 20;
    lowpass.frequency.setValueAtTime(lp0, start);
    highpass.frequency.setValueAtTime(hp0, start);

    if (layer.introSweep && fadeIn > 0.3) {
      lowpass.frequency.exponentialRampToValueAtTime(target.lp, start + Math.min(fadeIn, dur * 0.6));
    } else if (layer.bassSwapIn) {
      lowpass.frequency.exponentialRampToValueAtTime(target.lp, start + Math.min(Math.max(fadeIn, beat * 2), dur * 0.45));
    } else if (hp0 === 20 && target.hp > 20) {
      highpass.frequency.exponentialRampToValueAtTime(target.hp, start + Math.min(fadeIn, dur * 0.4));
    }

    const fadeOutStart = start + dur - fadeOut;
    if (layer.outroSweep && fadeOut > 0.3) {
      lowpass.frequency.setValueAtTime(Math.max(220, target.lp), fadeOutStart);
      lowpass.frequency.exponentialRampToValueAtTime(450, start + dur);
    } else if (layer.bassSwapOut) {
      lowpass.frequency.setValueAtTime(target.lp, fadeOutStart);
      lowpass.frequency.exponentialRampToValueAtTime(14000, start + dur);
    }

    source.start(start, layer.inAt, playSource);
    onProgress?.(((i + 1) / plan.layers.length) * 0.7);
  }

  const rendered = await offline.startRendering();
  preparedCache.clear();
  onProgress?.(0.7);
  return rendered;
}

/** 24-step equal-power (cos/sin) fade, safe alongside other automation. */
function scheduleEqualPower(param: AudioParam, start: number, duration: number, dir: 'in' | 'out', max = 1) {
  if (duration <= 0.01) {
    param.setValueAtTime(dir === 'in' ? max : 0.0001, start);
    return;
  }
  const steps = 24;
  for (let i = 0; i <= steps; i++) {
    const x = i / steps;
    const v = dir === 'in' ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2);
    param.linearRampToValueAtTime(Math.max(0.0001, Math.min(1, v)) * max, start + x * duration);
  }
}

/** Encodes an AudioBuffer to MP3 in chunks so the UI stays responsive. */
export async function audioBufferToMp3(
  buffer: AudioBuffer,
  kbps = 192,
  onProgress?: (p: number) => void,
): Promise<Blob> {
  const channels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const encoder = new Mp3Encoder(channels, sampleRate, kbps);
  const left = buffer.getChannelData(0);
  const right = channels > 1 ? buffer.getChannelData(1) : left;
  const blockSize = 1152;
  const chunks: Uint8Array[] = [];
  const total = buffer.length;

  for (let offset = 0; offset < total; offset += blockSize) {
    const end = Math.min(offset + blockSize, total);
    const l = new Int16Array(end - offset);
    const r = channels > 1 ? new Int16Array(end - offset) : undefined;
    for (let i = offset, j = 0; i < end; i++, j++) {
      l[j] = clamp(left[i], -1, 1) * 32767;
      if (r) r[j] = clamp(right[i], -1, 1) * 32767;
    }
    const mp3 = encoder.encodeBuffer(l, r);
    if (mp3.length > 0) chunks.push(new Uint8Array(mp3));
    if ((offset / blockSize) % 60 === 0) {
      onProgress?.(end / total);
      await new Promise((res) => setTimeout(res, 0));
    }
  }
  const tail = encoder.flush();
  if (tail.length > 0) chunks.push(new Uint8Array(tail));
  onProgress?.(1);
  return new Blob(chunks as BlobPart[], { type: 'audio/mpeg' });
}
