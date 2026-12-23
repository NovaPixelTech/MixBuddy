import MusicTempo from 'music-tempo';
import { Mp3Encoder } from '@breezystack/lamejs';
import type {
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
// Pro DJ mix planner
// Professional, deterministic 2-deck phrasing:
//  * Camelot-wheel harmonic ordering (or conservative ±2 st key lock)
//  * One shared beat grid, bar-aligned entry points, tiny pitch-fader corrections
//  * Short transitions only (4–16 beats) with equal-power crossfades and
//    smooth EQ bass swaps — never stacked full-spectrum tracks
//  * Per-track loudness matching and transparent mastering
// ---------------------------------------------------------------------------
type PreparedInfo = {
  track: Track;
  alpha: number; // WSOLA tempo factor (1 = untouched audio)
  rate: number; // playbackRate
  semitones: number; // intended harmonic transposition
  duration: number; // prepared buffer duration
  u0: number; // first beat in prepared buffer time
  pu: number; // beat period in prepared buffer time
  gain: number; // loudness normalisation
  bandEnergy: (u: number, band: 'energy' | 'low' | 'high') => number;
};

type DeckRun = {
  info: PreparedInfo;
  startAt: number;
  endAt: number;
  inAt: number;
  fadeIn: number;
  fadeOut: number;
  introSweep: boolean;
  outroSweep: boolean;
  bassSwapIn: boolean;
  bassSwapOut: boolean;
  bassSwapAt?: number;
};

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 120;
}

/** Distance on the Camelot wheel: 0 = same key, 0.25 = relative major/minor,
 *  0.6 = ±1 Camelot step (perfect harmonic mix), higher = increasingly distant. */
function camelotDistance(a: MusicalKey, b: MusicalKey): number {
  const pa = parseCamelot(a.camelot);
  const pb = parseCamelot(b.camelot);
  if (!pa || !pb) return 2.5;
  let steps = Math.abs(pa.num - pb.num);
  steps = Math.min(steps, 12 - steps);
  if (steps === 0) return pa.letter === pb.letter ? 0 : 0.25;
  if (steps === 1) return pa.letter === pb.letter ? 0.55 : 1.35;
  if (steps === 2) return pa.letter === pb.letter ? 1.3 : 2.1;
  return 2.4 + steps * 0.35;
}

function parseCamelot(c: string): { num: number; letter: string } | null {
  const m = /^(\d{1,2})([AB])$/.exec(c.trim());
  return m ? { num: Number(m[1]), letter: m[2] } : null;
}

function chooseTargetKey(
  ready: Track[],
  mode: MixSettings['keyMode'],
  style: MixSettings['style'],
): MusicalKey | null {
  if (mode !== 'lock') return null; // Camelot-compatible / off: never pitch-shift the key
  let best: MusicalKey | null = null;
  let bestCost = Infinity;
  for (const candidate of ready) {
    const k = candidate.analysis!.key;
    let cost = 0;
    for (const t of ready) {
      const shift = Math.abs(harmonicShift(t.analysis!.key, k));
      // Hard preference for keeping every deck within ±2 semitones
      cost += Math.max(0, shift - 2) * 12 + shift * 0.5;
    }
    if ((style === 'club' || style === 'peak') && k.mode === 'minor') cost -= 0.8;
    if (style === 'harmonic' && k.mode === 'major') cost -= 0.4;
    if (cost < bestCost) { bestCost = cost; best = k; }
  }
  return best ? { ...best, confidence: 1 } : null;
}

function loudnessGain(buffer: AudioBuffer | undefined): number {
  if (!buffer) return 1;
  const stride = Math.max(1, Math.floor(buffer.length / 120000));
  let sum = 0, peak = 0, count = 0;
  if (typeof buffer.getChannelData !== 'function') return 1;
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i += stride) {
      const v = data[i];
      sum += v * v;
      peak = Math.max(peak, Math.abs(v));
      count++;
    }
  }
  const rms = Math.sqrt(sum / Math.max(1, count));
  // Match every deck to ~ -17 dBFS RMS while keeping generous transient headroom.
  return clamp(Math.min(0.135 / Math.max(0.005, rms), 0.70 / Math.max(0.01, peak)), 0.25, 2.2);
}

/**
 * Chooses one common tempo and conservative rate/alpha per deck.
 * When the library's tempos are within ~±4%, alpha stays 1 and beatmatching is
 * done purely via a subtle pitch-fader playbackRate — no time-stretch artefacts.
 */
function createPreparedInfos(ready: Track[], settings: MixSettings): {
  infos: PreparedInfo[];
  targetBpm: number;
  targetKey: MusicalKey | null;
  keyShifts: Record<string, number>;
  stretchAlphas: Record<string, number>;
} {
  const targetKey = chooseTargetKey(ready, settings.keyMode, settings.style);
  const ALPHA_MIN = 0.92;
  const ALPHA_MAX = 1.08;
  const shifts = ready.map((t) =>
    targetKey ? clamp(harmonicShift(t.analysis!.key, targetKey), -2, 2) : 0,
  );
  const baseRate = shifts.map((s) => Math.pow(2, s / 12));
  const center = median(ready.map((t, i) => t.analysis!.bpm * baseRate[i]));

  let targetBpm = center;
  let bestCost = Infinity;
  for (let bpm = 82; bpm <= 160; bpm += 0.5) {
    let cost = Math.abs(bpm - center) * 0.008;
    let ok = true;
    for (let i = 0; i < ready.length; i++) {
      const alpha = bpm / (ready[i].analysis!.bpm * baseRate[i]);
      if (alpha < ALPHA_MIN || alpha > ALPHA_MAX) { ok = false; break; }
      // Strongly prefer no time-stretch, then small stretches
      cost += Math.abs(alpha - 1) * 1.6 + Math.max(0, Math.abs(alpha) - 1.04) * 12;
    }
    if (ok && cost < bestCost) { bestCost = cost; targetBpm = bpm; }
  }

  const P = 60 / targetBpm;
  const keyShifts: Record<string, number> = {};
  const stretchAlphas: Record<string, number> = {};
  const infos = ready.map((t, i) => {
    const a = t.analysis!;
    const alpha = clamp(targetBpm / (a.bpm * baseRate[i]), ALPHA_MIN, ALPHA_MAX);
    // Exact beat lock: playbackRate compensates the residual after WSOLA.
    const rate = targetBpm / (a.bpm * alpha);
    const duration = a.duration / alpha;
    const u0 = a.beatMap.phase / alpha;
    const pu = P * rate;
    keyShifts[t.id] = targetKey ? shifts[i] : 0;
    stretchAlphas[t.id] = Math.round(alpha * 10000) / 10000;

    const sample = (arr: number[], u: number) => {
      const idx = clamp(Math.floor((u / Math.max(0.01, duration)) * arr.length), 0, arr.length - 1);
      return arr[idx] ?? 0.5;
    };
    return {
      track: t,
      alpha,
      rate,
      semitones: shifts[i],
      duration,
      u0,
      pu,
      gain: loudnessGain(t.buffer),
      bandEnergy: (u: number, band: 'energy' | 'low' | 'high') => sample(
        band === 'low' ? a.beatMap.lowCurve : band === 'high' ? a.beatMap.highCurve : a.beatMap.energyCurve,
        u,
      ),
    };
  });
  return { infos, targetBpm, targetKey, keyShifts, stretchAlphas };
}

function arcTarget(pos: number, style: MixSettings['style']): number {
  const p = clamp(pos, 0, 1);
  switch (style) {
    case 'peak':
      return clamp(0.55 + 0.45 * Math.sin(Math.min(1, p * 1.7) * Math.PI / 2), 0.3, 1);
    case 'progressive': {
      const base = 0.2 + 0.75 * Math.pow(p, 1.3);
      return clamp(base - 0.35 * Math.exp(-Math.pow((p - 0.45) / 0.11, 2)), 0.15, 1);
    }
    case 'harmonic':
      return clamp(0.42 + 0.3 * Math.sin(p * Math.PI), 0.25, 1);
    case 'smooth':
      return clamp(0.3 + 0.35 * Math.sin(p * Math.PI), 0.2, 0.8);
    case 'club':
    default: {
      const peak = 0.7;
      return clamp(p <= peak ? 0.22 + 0.78 * (p / peak) : 1 - 0.35 * ((p - peak) / (1 - peak)), 0.15, 1);
    }
  }
}

/** Deterministic beam search over track order: harmonic compatibility first,
 *  then tempo continuity and the style's musical energy arc. */
function orderTracks(infos: PreparedInfo[], settings: MixSettings): PreparedInfo[] {
  const n = infos.length;
  if (n <= 2) return infos;
  const costEdge = (a: PreparedInfo, b: PreparedInfo) => {
    const harm = settings.keyMode === 'off'
      ? 0
      : settings.keyMode === 'lock'
        ? 0.15 * Math.abs(a.track.analysis!.brightness - b.track.analysis!.brightness)
        : camelotDistance(a.track.analysis!.key, b.track.analysis!.key);
    const tempo = Math.abs(a.track.analysis!.bpm - b.track.analysis!.bpm) / 7;
    const mood = Math.abs(a.track.analysis!.brightness - b.track.analysis!.brightness) * 0.45;
    return harm * 1.35 + tempo + mood;
  };

  type Beam = { seq: number[]; used: boolean[]; cost: number };
  let beam: Beam[] = infos.map((_, i) => {
    const used = new Array<boolean>(n).fill(false);
    used[i] = true;
    return { seq: [i], used, cost: Math.abs(infos[i].track.analysis!.energy - arcTarget(0, settings.style)) * 1.2 };
  });
  const WIDTH = 64;
  for (let pos = 1; pos < n; pos++) {
    const next: Beam[] = [];
    for (const b of beam) {
      const last = infos[b.seq[b.seq.length - 1]];
      for (let j = 0; j < n; j++) {
        if (b.used[j]) continue;
        const c = infos[j];
        const cost = b.cost + costEdge(last, c)
          + Math.abs(c.track.analysis!.energy - arcTarget(pos / (n - 1), settings.style)) * 1.2;
        next.push({ seq: [...b.seq, j], used: [...b.used], cost });
        next[next.length - 1].used[j] = true;
      }
    }
    next.sort((a, b) => a.cost - b.cost);
    beam = next.slice(0, WIDTH);
  }
  return beam[0].seq.map((i) => infos[i]);
}

/** Picks a bar-aligned in-point whose musical bars coincide with the global grid. */
function pickInPoint(info: PreparedInfo, targetEnergy: number, gridBar: number, preferDrop: boolean): number {
  const bar = 4 * info.pu;
  const minPlaySource = Math.min(info.duration * 0.42, 50 * info.rate);
  const maxIn = Math.max(info.u0, info.duration - minPlaySource);
  const a = info.track.analysis!;
  const dropU = (a.beatMap.dropAt / a.duration) * info.duration;
  const introU = (a.beatMap.introEnd / a.duration) * info.duration;
  const outroU = (a.beatMap.outroStart / a.duration) * info.duration;

  let bestU = info.u0;
  let bestScore = -Infinity;
  const phaseOffset = ((gridBar % 4) + 4) % 4;
  // Walk bar-aligned candidate beats with the same bar phase as the global grid
  for (let k = 0; k <= Math.floor((maxIn - info.u0) / bar) + 1; k++) {
    const beatIdx = phaseOffset + 4 * k;
    const u = info.u0 + beatIdx * info.pu;
    if (u < info.u0 - 1e-6 || u > maxIn) continue;
    const e = info.bandEnergy(u, 'energy');
    let score = 1.2 - Math.abs(e - targetEnergy) * 1.8;
    if (preferDrop) score += 0.35 * Math.exp(-Math.pow((u - dropU) / (info.duration * 0.16), 2));
    else score += 0.25 * Math.exp(-Math.pow((u - Math.max(introU, info.duration * 0.1)) / (info.duration * 0.2), 2));
    if (u > outroU) score -= 0.5; // avoid starting inside an outro
    if (score > bestScore) { bestScore = score; bestU = u; }
  }
  return bestU;
}

export function buildLayeredMixPlan(tracks: Track[], settings: MixSettings): MixPlan {
  const ready = tracks.filter((t) => t.analysis && t.buffer);
  if (ready.length < 1) {
    return {
      layers: [], events: [], totalDuration: 0, targetBpm: 120, targetKey: null,
      keyShifts: {}, stretchAlphas: {}, energyCurve: [], maxSimultaneous: 0,
      transitionBeats: 0, layerCount: 0,
    };
  }

  const { infos, targetBpm, targetKey, keyShifts, stretchAlphas } = createPreparedInfos(ready, settings);
  const ordered = orderTracks(infos, settings);
  const n = ordered.length;
  const P = 60 / targetBpm;
  const transitionBeats = settings.transition === 'short' ? 4 : settings.transition === 'classic' ? 8 : 16;
  const crossDur = clamp(transitionBeats * P, 2.2, 12);
  const targetSec = settings.targetMinutes * 60;
  const idealPlay = (targetSec + Math.max(0, n - 1) * crossDur) / n;
  const bar = 4 * P;

  const runs: DeckRun[] = [];
  const events: MixEvent[] = [];
  const trackNames = (ids: string[]) => ids.map((id) => ready.find((t) => t.id === id)?.name ?? 'Track');

  // First deck: begin on the first track's intro, aligned to global bar 0
  const first = ordered[0];
  const firstIn = pickInPoint(first, arcTarget(0, settings.style), 0, false);
  const firstFadeIn = Math.min(settings.introSeconds, (first.duration - firstIn) / first.rate * 0.35);
  runs.push({
    info: first, startAt: 0, endAt: 0, inAt: firstIn,
    fadeIn: firstFadeIn, fadeOut: 0, introSweep: true, outroSweep: false,
    bassSwapIn: false, bassSwapOut: false,
  });
  events.push({
    kind: 'intro', at: 0, label: `Intro · ${first.track.name}`,
    detail: `Filter opening · ${targetBpm} BPM · bar 1`,
    trackIds: [first.track.id], activeCount: 1, section: 0,
  });

  for (let i = 1; i < n; i++) {
    const prev = runs[i - 1];
    const cur = ordered[i];
    const prevAvail = (prev.info.duration - prev.inAt) / prev.info.rate;
    const prevNaturalEnd = prev.startAt + prevAvail;
    const minPlay = Math.min(5, prevAvail * 0.28);
    const desiredCross = prev.startAt + idealPlay - crossDur;
    let crossStart = Math.round(desiredCross / bar) * bar;
    crossStart = clamp(crossStart, prev.startAt + Math.min(firstFadeIn + 1, minPlay), Math.max(prev.startAt + 1, prevNaturalEnd - crossDur - 0.5));
    crossStart = Math.round(crossStart / P) * P; // exact beat-grid alignment

    const cross = Math.min(crossDur, Math.max(1.5, prevNaturalEnd - crossStart));
    const crossEnd = crossStart + cross;
    const gridBar = Math.round(crossStart / P);
    const inAt = pickInPoint(cur, arcTarget(i / (n - 1), settings.style), gridBar, settings.style === 'peak' || settings.style === 'club');
    const swapOffset = Math.round((cross * 0.62) / P) * P;
    const bassSwapAt = crossStart + clamp(swapOffset, cross * 0.3, cross * 0.8);

    prev.endAt = crossEnd;
    prev.fadeOut = cross;
    prev.outroSweep = false;
    prev.bassSwapOut = true;
    prev.bassSwapAt = bassSwapAt;

    runs.push({
      info: cur, startAt: crossStart, endAt: 0, inAt,
      fadeIn: cross, fadeOut: 0, introSweep: false, outroSweep: false,
      bassSwapIn: true, bassSwapOut: false, bassSwapAt,
    });

    const names = trackNames([prev.info.track.id, cur.track.id]);
    const shift = keyShifts[cur.track.id] ?? 0;
    const harmonicDetail = settings.keyMode === 'lock'
      ? `${shift > 0 ? '+' : ''}${shift} st key lock`
      : settings.keyMode === 'compatible'
        ? `Camelot ${cur.track.analysis!.key.camelot} · harmonic mix`
        : 'beat-matched blend';
    events.push({
      kind: 'layer-in', at: crossStart, label: `${cur.track.name} enters`,
      detail: `${crossBeatsFromSec(cross, P)}-beat EQ blend · ${harmonicDetail}`,
      trackIds: [prev.info.track.id, cur.track.id], activeCount: 2, section: i,
    });
    events.push({
      kind: 'bass-swap', at: bassSwapAt, label: `Bass swap → ${cur.track.name}`,
      detail: `Low-end handover on the grid · ${names[0]} out, ${names[1]} in`,
      trackIds: [prev.info.track.id, cur.track.id], activeCount: 2, section: i,
    });
    events.push({
      kind: 'layer-out', at: crossEnd, label: `${prev.info.track.name} exits`,
      detail: `Clean phrase handover · 1 deck playing`,
      trackIds: [cur.track.id], activeCount: 1, section: i,
    });
  }

  const last = runs[n - 1];
  const lastAvail = (last.info.duration - last.inAt) / last.info.rate;
  const lastPlay = Math.min(lastAvail, idealPlay + crossDur + settings.outroSeconds);
  last.endAt = last.startAt + lastPlay;
  last.fadeOut = Math.min(settings.outroSeconds, lastPlay * 0.3);
  last.outroSweep = true;
  events.push({
    kind: 'outro', at: last.endAt - last.fadeOut, label: `Outro · ${last.info.track.name}`,
    detail: 'Filter close & fade out', trackIds: [last.info.track.id], activeCount: 1, section: n,
  });

  // Mood markers (energy drops / drops) — descriptive only, no extra audio layers
  runs.forEach((r, idx) => {
    const a = r.info.track.analysis!;
    const dropMix = r.startAt + ((a.beatMap.dropAt / a.duration) * r.info.duration - r.inAt) / r.info.rate;
    if (dropMix > r.startAt + 1 && dropMix < r.endAt - 2) {
      const overlap = runs.some((other) => other !== r && dropMix >= other.startAt && dropMix <= other.endAt);
      events.push({
        kind: 'peak', at: dropMix, label: `Drop · ${r.info.track.name}`,
        detail: `${a.mood} · phrase accent`,
        trackIds: overlap ? [r.info.track.id, ...runs.filter((o) => o !== r && dropMix >= o.startAt && dropMix <= o.endAt).map((o) => o.info.track.id)] : [r.info.track.id],
        activeCount: overlap ? 2 : 1, section: idx,
      });
    }
  });
  events.sort((a, b) => a.at - b.at);

  const totalDuration = runs.reduce((m, r) => Math.max(m, r.endAt), 0);
  const layers: MixLayer[] = runs.map((r, i) => ({
    id: `${r.info.track.id}-${i}`,
    trackId: r.info.track.id,
    startAt: Math.round(r.startAt * 1000) / 1000,
    endAt: Math.round(r.endAt * 1000) / 1000,
    inAt: Math.round(r.inAt * 1000) / 1000,
    rate: Math.round(r.info.rate * 10000) / 10000,
    band: 'full',
    gain: Math.round(r.info.gain * 1000) / 1000,
    fadeIn: Math.round(r.fadeIn * 1000) / 1000,
    fadeOut: Math.round(r.fadeOut * 1000) / 1000,
    introSweep: r.introSweep,
    outroSweep: r.outroSweep,
    bassSwapIn: r.bassSwapIn,
    bassSwapOut: r.bassSwapOut,
    bassSwapAt: r.bassSwapAt !== undefined ? Math.round(r.bassSwapAt * 1000) / 1000 : undefined,
  }));

  // Arrangement energy curve for the set map
  const buckets = 64;
  const energyCurve: number[] = [];
  for (let b = 0; b < buckets; b++) {
    const t = ((b + 0.5) / buckets) * totalDuration;
    let e = 0;
    for (const r of runs) {
      if (t >= r.startAt && t <= r.endAt) {
        const u = r.inAt + (t - r.startAt) * r.info.rate;
        e = Math.max(e, r.info.bandEnergy(u, 'energy') * 0.65 + r.info.track.analysis!.energy * 0.35);
      }
    }
    energyCurve.push(clamp(e || arcTarget(t / Math.max(1, totalDuration), settings.style), 0.05, 1));
  }

  return {
    layers, events, totalDuration, targetBpm, targetKey, keyShifts, stretchAlphas,
    energyCurve, maxSimultaneous: 2, transitionBeats, layerCount: layers.length,
  };
}

function crossBeatsFromSec(sec: number, period: number): number {
  return Math.max(1, Math.round(sec / period));
}

/**
 * Offline render with professional, transparent processing:
 *  - WSOLA only when strictly needed (alpha within 0.92..1.08)
 *  - Loudness-matched decks, equal-power fades, smooth EQ bass swap
 *  - Gentle sub sonics filter + light glue compression + peak normalisation
 */
export async function renderLayeredMix(
  tracks: Track[],
  plan: MixPlan,
  onProgress?: (p: number) => void,
): Promise<AudioBuffer> {
  const sampleRate = 44100;
  const length = Math.ceil((plan.totalDuration + 2) * sampleRate);
  const offline = new OfflineAudioContext(2, length, sampleRate);

  const subFilter = offline.createBiquadFilter();
  subFilter.type = 'highpass';
  subFilter.frequency.value = 26;
  subFilter.Q.value = 0.707;

  const glue = offline.createDynamicsCompressor();
  glue.threshold.value = -12;
  glue.knee.value = 18;
  glue.ratio.value = 2;
  glue.attack.value = 0.015;
  glue.release.value = 0.22;

  const masterTrim = offline.createGain();
  masterTrim.gain.value = 0.9;

  subFilter.connect(glue);
  glue.connect(masterTrim);
  masterTrim.connect(offline.destination);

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

  const beat = 60 / Math.max(60, plan.targetBpm);
  const HP_PASS = 26;
  const HP_SWAP = 210;
  const LP_FULL = 20000;
  const LP_SWAP = 13000;

  for (let i = 0; i < plan.layers.length; i++) {
    const layer = plan.layers[i];
    const buffer = await getPrepared(layer.trackId);
    if (!buffer) continue;

    const source = offline.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = layer.rate;

    const lowpass = offline.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.Q.value = 0.707;
    lowpass.frequency.value = LP_FULL;

    const highpass = offline.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.Q.value = 0.707;
    highpass.frequency.value = HP_PASS;

    const gain = offline.createGain();
    source.connect(lowpass);
    lowpass.connect(highpass);
    highpass.connect(gain);
    gain.connect(subFilter);

    const start = Math.max(0, layer.startAt);
    const playSource = Math.max(0.1, Math.min(layer.endAt - layer.startAt, buffer.duration - layer.inAt) * layer.rate);
    const dur = playSource / layer.rate;
    const fadeIn = Math.min(layer.fadeIn, dur * 0.45);
    const fadeOut = Math.min(layer.fadeOut, dur * 0.45);

    scheduleEqualPower(gain.gain, start, fadeIn, 'in', layer.gain);
    scheduleEqualPower(gain.gain, start + dur - fadeOut, fadeOut, 'out', layer.gain);

    // Intro filter opening
    if (layer.introSweep && fadeIn > 1) {
      lowpass.frequency.setValueAtTime(1100, start);
      lowpass.frequency.exponentialRampToValueAtTime(LP_FULL, start + fadeIn);
    }

    // EQ transition: incoming stays bass-cut (and slightly air-cut) until the
    // bass-swap beat, then smoothly opens its lows as the outgoing deck raises
    // its high-pass — continuous low end, no frequency masking, no clicks.
    if (layer.bassSwapIn && layer.bassSwapAt !== undefined) {
      const swap = clamp(layer.bassSwapAt, start + 0.1, start + dur - 0.1);
      const openEnd = Math.min(start + dur, swap + beat * 1.25);
      if (fadeIn > 0.1) {
        highpass.frequency.setValueAtTime(HP_SWAP, start);
        lowpass.frequency.setValueAtTime(LP_SWAP, start);
      }
      highpass.frequency.setValueAtTime(HP_SWAP, swap);
      highpass.frequency.exponentialRampToValueAtTime(HP_PASS, openEnd);
      lowpass.frequency.setValueAtTime(LP_SWAP, swap);
      lowpass.frequency.exponentialRampToValueAtTime(LP_FULL, openEnd);
    }

    if (layer.bassSwapOut && layer.bassSwapAt !== undefined) {
      const swap = clamp(layer.bassSwapAt, start + 0.1, start + dur - 0.1);
      const cutStart = Math.max(start, swap - beat * 0.75);
      const cutEnd = Math.min(start + dur, swap + beat * 0.6);
      highpass.frequency.setValueAtTime(HP_PASS, cutStart);
      highpass.frequency.exponentialRampToValueAtTime(HP_SWAP, cutEnd);
      const fadeOutStart = start + dur - fadeOut;
      if (fadeOut > 0.5 && fadeOutStart < LP_FULL) {
        lowpass.frequency.setValueAtTime(LP_FULL, fadeOutStart);
      }
    }

    // Outro filter close
    if (layer.outroSweep && fadeOut > 1) {
      const fadeOutStart = start + dur - fadeOut;
      lowpass.frequency.setValueAtTime(LP_FULL, fadeOutStart);
      lowpass.frequency.exponentialRampToValueAtTime(800, start + dur);
    }

    source.start(start, layer.inAt, playSource);
    onProgress?.(((i + 1) / plan.layers.length) * 0.85);
  }

  const rendered = await offline.startRendering();
  // Transparent peak normalisation to -1 dBFS (no hard clipping or pumping).
  let peak = 0;
  for (let c = 0; c < rendered.numberOfChannels; c++) {
    const data = rendered.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
    }
  }
  if (peak > 1e-4) {
    const scale = clamp(0.89 / peak, 0.1, 1.45);
    if (Math.abs(scale - 1) > 0.005) {
      for (let c = 0; c < rendered.numberOfChannels; c++) {
        const data = rendered.getChannelData(c);
        for (let i = 0; i < data.length; i++) data[i] = clamp(data[i] * scale, -0.995, 0.995);
      }
    }
  }
  onProgress?.(1);
  return rendered;
}

/** 24-step linear approximation of an equal-power (cos/sin) fade. */
function scheduleEqualPower(param: AudioParam, start: number, duration: number, dir: 'in' | 'out', max: number) {
  if (duration <= 0.01) {
    param.setValueAtTime(dir === 'in' ? max : 0.0001, start);
    return;
  }
  const steps = 24;
  param.setValueAtTime(dir === 'in' ? 0.0001 : max, start);
  for (let i = 1; i <= steps; i++) {
    const x = i / steps;
    const v = dir === 'in' ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2);
    param.linearRampToValueAtTime(Math.max(0.0001, Math.min(1, v)) * max, start + x * duration);
  }
}

/** Encodes an AudioBuffer to MP3 in chunks so the UI stays responsive. */
export async function audioBufferToMp3(
  buffer: AudioBuffer,
  kbps = 256,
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

export function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const bitDepth = 16;
  const samples = buffer.length;
  const blockAlign = numChannels * bitDepth / 8;
  const dataSize = samples * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) channels.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < numChannels; c++) {
      const s = clamp(channels[c][i], -1, 1);
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}
