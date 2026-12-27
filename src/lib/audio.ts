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
import { detectKeyAndBands } from './key';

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
  let tempoTracker: any = null;
  let tempoTimeStep = 0.01;
  try {
    const step = Math.max(1, Math.round(sampleRate / 22050));
    const effRate = sampleRate / step;
    const hopSize = Math.round(effRate / 100);
    tempoTimeStep = hopSize / effRate;
    const down = new Float32Array(Math.ceil(length / step));
    for (let i = 0, j = 0; i < length; i += step, j++) down[j] = mono[i];
    const mt = new (MusicTempo as any)(down, { bufferSize: 1024, hopSize, timeStep: tempoTimeStep });
    tempoTracker = mt;
    const rawBpm = Number(mt.tempo) || 60 / Number(mt.beatInterval);
    const nativeBeats = Array.isArray(mt.beats) ? mt.beats.filter((t: number) => Number.isFinite(t)) : [];
    const intervals = nativeBeats.slice(1).map((t: number, i: number) => t - nativeBeats[i])
      .filter((interval: number) => interval > 0.25 && interval < 1.5);
    const beatInterval = intervals.length > 2 ? median(intervals) : 60 / rawBpm;
    bpm = clamp(60 / (beatInterval || 0.5), 60, 200);
    bpm = Math.round(bpm * 100) / 100;
  } catch {
    bpm = estimateBpmFromEnergy(mono, sampleRate);
  }

  // Fine-grained 10ms envelope for sub-beat phase refinement.
  const hop = Math.max(64, Math.floor(sampleRate * 0.01));
  const hopSec = hop / sampleRate;
  const frames = Math.max(1, Math.ceil(length / hop));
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

  // Refine MusicTempo's beat-grid phase against its spectral-flux onset curve.
  // Search at 5ms resolution and score each predicted beat within a ±20ms window.
  const flux = tempoTracker?.spectralFlux as number[] | undefined;
  const fluxMax = flux?.reduce((max, value) => Math.max(max, value), 0) ?? 0;
  const onsetMax = onset.reduce((max, value) => Math.max(max, value), 1e-9);
  const nativeBeats = Array.isArray(tempoTracker?.beats)
    ? tempoTracker.beats.filter((t: number) => Number.isFinite(t) && t >= 0 && t < duration)
    : [];
  let period = 60 / bpm;
  if (flux?.length && fluxMax > 0) {
    // Refine MusicTempo's estimate with onset-flux autocorrelation near its
    // reported period, then use a parabolic peak fit for sub-frame precision.
    const expectedLag = period / tempoTimeStep;
    const searchRadius = Math.max(2, Math.round(expectedLag * 0.03));
    const minLag = Math.max(2, Math.floor(expectedLag) - searchRadius);
    const maxLag = Math.min(flux.length - 2, Math.ceil(expectedLag) + searchRadius);
    const lagScores: number[] = [];
    for (let lag = minLag; lag <= maxLag; lag++) {
      let score = 0;
      for (let i = 0; i + lag < flux.length; i++) score += flux[i] * flux[i + lag];
      lagScores.push(score);
    }
    const bestIndex = lagScores.indexOf(Math.max(...lagScores));
    const bestLag = minLag + bestIndex;
    let fractionalLag = 0;
    if (bestIndex > 0 && bestIndex < lagScores.length - 1) {
      const left = lagScores[bestIndex - 1];
      const center = lagScores[bestIndex];
      const right = lagScores[bestIndex + 1];
      const denominator = left - 2 * center + right;
      if (Math.abs(denominator) > 1e-12) fractionalLag = clamp(0.5 * (left - right) / denominator, -0.5, 0.5);
    }
    const refinedPeriod = (bestLag + fractionalLag) * tempoTimeStep;
    if (Number.isFinite(refinedPeriod) && refinedPeriod > 0) {
      period = refinedPeriod;
      bpm = Math.round((60 / period) * 100) / 100;
    }
  }
  const nativePhase = nativeBeats.length ? ((nativeBeats[0] % period) + period) % period : 0;
  const scoreAt = (time: number) => {
    let bestFlux = 0;
    let bestOnset = 0;
    for (let offset = -2; offset <= 2; offset++) {
      const t = time + offset * hopSec;
      if (t < 0 || t >= duration) continue;
      const onsetIdx = clamp(Math.floor(t / hopSec), 0, frames - 1);
      bestOnset = Math.max(bestOnset, onset[onsetIdx] / onsetMax);
      if (flux?.length && fluxMax > 0) {
        const fluxIdx = clamp(Math.round(t / tempoTimeStep), 0, flux.length - 1);
        bestFlux = Math.max(bestFlux, flux[fluxIdx] / fluxMax);
      }
    }
    return flux?.length && fluxMax > 0 ? bestFlux * 0.82 + bestOnset * 0.18 : bestOnset;
  };
  let bestPhase = 0;
  let bestScore = -Infinity;
  const phaseScores: number[] = [];
  const phaseSteps = Math.max(100, Math.round(period / 0.005));
  for (let s = 0; s < phaseSteps; s++) {
    const cand = (s / phaseSteps) * period;
    let score = 0;
    for (let t = cand; t < duration; t += period) {
      score += scoreAt(t);
    }
    if (nativeBeats.length) {
      const direct = Math.abs(cand - nativePhase);
      const circular = Math.min(direct, period - direct);
      score += Math.exp(-Math.pow(circular / 0.025, 2)) * 0.015 * (duration / period);
    }
    phaseScores.push(score);
    if (score > bestScore) { bestScore = score; bestPhase = cand; }
  }

  const beatTimes: number[] = [];
  for (let t = bestPhase; t < duration; t += period) beatTimes.push(Math.round(t * 1000) / 1000);
  const scoreMean = phaseScores.reduce((sum, score) => sum + score, 0) / Math.max(1, phaseScores.length);
  const phaseContrast = clamp((bestScore - scoreMean) / Math.max(0.001, Math.abs(bestScore)), 0, 1);
  const nativeIntervals = nativeBeats.slice(1).map((t: number, i: number) => t - nativeBeats[i])
    .filter((interval: number) => interval > period * 0.65 && interval < period * 1.35);
  const relativeJitter = nativeIntervals.length
    ? median(nativeIntervals.map((interval: number) => Math.abs(interval - period) / period))
    : 0.12;
  const gridConfidence = Math.round(clamp(0.25 + phaseContrast * 0.35 + (1 - clamp(relativeJitter / 0.12, 0, 1)) * 0.4, 0.2, 0.99) * 100) / 100;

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

  const { key, bands, bandCurve, chromaCurve } = detectKeyAndBands(mono, sampleRate, buckets);

  return {
    bpm,
    energy,
    brightness,
    duration,
    mood: describeMood(energy, brightness, bpm),
    key,
    bands,
    chromaCurve,
    beatMap: {
      bpm,
      phase: Math.round(bestPhase * 1000) / 1000,
      confidence: gridConfidence,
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
  const minLag = Math.floor((60 / 200) * 20);
  const maxLag = Math.floor((60 / 60) * 20);
  let bestLag = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= Math.min(maxLag, Math.floor(energies.length / 2)); lag++) {
    let score = 0;
    for (let i = 0; i < energies.length - lag; i++) score += energies[i] * energies[i + lag];
    if (score > bestScore) { bestScore = score; bestLag = lag; }
  }
  return Math.round(clamp(60 / (bestLag * 0.05), 60, 200) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Pro DJ mix planner
// Professional, deterministic 2-deck phrasing:
//  * Tracks are sequenced by tempo continuity and the style's energy arc;
//    they play at their original key (no pitch/key resampling)
//  * One shared beat grid, bar-aligned entry points
//  * Beat-locked transitions from 4 to 128 beats with equal-power crossfades and
//    smooth EQ bass swaps — never stacked full-spectrum tracks
//  * Per-track loudness matching and transparent mastering
// ---------------------------------------------------------------------------
type PreparedInfo = {
  track: Track;
  rate: number; // playbackRate (pitch-fader tempo sync)
  syncErrorPercent: number;
  semitones: number; // always 0 (no key transposition)
  duration: number; // prepared buffer duration
  u0: number; // first beat in prepared buffer time
  pu: number; // beat period in prepared buffer time
  bandEnergy: (u: number, band: 'energy' | 'low' | 'high') => number;
};

type DeckRun = {
  info: PreparedInfo;
  startAt: number;
  endAt: number;
  inAt: number;
  looped: boolean;
  loopEnd?: number;
  fadeIn: number;
  fadeOut: number;
  introSweep: boolean;
  outroSweep: boolean;
  bassSwapIn: boolean;
  bassSwapOut: boolean;
  bassSwapAt?: number;
};

function loopEndFor(info: PreparedInfo, inAt: number): number {
  const sourceBeat = 60 / info.track.analysis!.bpm;
  const availableBeats = Math.max(1, Math.floor((info.duration - inAt) / sourceBeat));
  const bars = Math.floor(availableBeats / 4);
  const loopBars = bars >= 4 ? Math.min(32, Math.floor(bars / 4) * 4) : Math.max(1, bars);
  return Math.min(info.duration, inAt + Math.max(1, loopBars * 4) * sourceBeat);
}

function markLoopIfNeeded(run: DeckRun) {
  const sourceNeeded = (run.endAt - run.startAt) * run.info.rate;
  const sourceAvailable = run.info.duration - run.inAt;
  run.looped = sourceNeeded > sourceAvailable + 0.01;
  if (run.looped) run.loopEnd = loopEndFor(run.info, run.inAt);
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 120;
}

export function loudnessGain(
  buffer: AudioBuffer | undefined,
  startAt = 0,
  endAt = buffer?.duration ?? 0,
): number {
  if (!buffer) return 1;
  const start = clamp(Math.floor(startAt * buffer.sampleRate), 0, Math.max(0, buffer.length - 1));
  const end = clamp(Math.ceil(endAt * buffer.sampleRate), start + 1, buffer.length);
  const stride = Math.max(1, Math.floor((end - start) / 120000));
  let sum = 0, peak = 0, count = 0;
  if (typeof buffer.getChannelData !== 'function') return 1;
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
    const data = buffer.getChannelData(c);
    const channelStart = clamp(start, 0, Math.max(0, data.length - 1));
    const channelEnd = clamp(end, channelStart + 1, data.length);
    for (let i = channelStart; i < channelEnd; i += stride) {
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
 * Chooses one common target tempo and a conservative playbackRate per deck.
 * No time-stretch is ever used; beatmatching is done via subtle pitch-fader
 * playbackRate corrections only, so audio stays pristine.
 */
function createPreparedInfos(ready: Track[]): {
  infos: PreparedInfo[];
  targetBpm: number;
  excludedTrackIds: string[];
} {
  // Tracks play at their original key; ordering uses tempo + energy arc only.
  const bpms = ready.map((t) => t.analysis!.bpm);
  const center = median(bpms);
  const candidateTargets = [...new Set([
    center,
    ...bpms,
    ...bpms.flatMap((bpm) => [bpm * 0.92, bpm * 1.08]),
  ])];
  let bestGroup = ready;
  let targetBpm = center;
  if (ready.length > 1) {
    let bestCount = 0;
    let bestDistance = Infinity;
    for (const candidate of candidateTargets) {
      const group = ready.filter((track) => {
        const ratio = candidate / track.analysis!.bpm;
        return ratio >= 0.92 - 1e-9 && ratio <= 1.08 + 1e-9;
      });
      const distance = Math.abs(candidate - center);
      if (group.length > bestCount || (group.length === bestCount && distance < bestDistance)) {
        bestCount = group.length;
        bestDistance = distance;
        bestGroup = group;
      }
    }
    if (bestCount >= 2) {
      const lower = Math.max(...bestGroup.map((track) => track.analysis!.bpm * 0.92));
      const upper = Math.min(...bestGroup.map((track) => track.analysis!.bpm * 1.08));
      targetBpm = clamp(median(bestGroup.map((track) => track.analysis!.bpm)), lower, upper);
    } else {
      bestGroup = ready;
    }
  }

  const selectedIds = new Set(bestGroup.map((track) => track.id));
  const infos = bestGroup.map((t) => {
    const a = t.analysis!;
    // Pure pitch-fader tempo sync; no time-stretch (no WSOLA).
    const rate = clamp(targetBpm / a.bpm, 0.92, 1.08);
    const duration = a.duration;
    const u0 = a.beatMap.phase;
    const pu = 60 / a.bpm;

    const sample = (arr: number[], u: number) => {
      const idx = clamp(Math.floor((u / Math.max(0.01, duration)) * arr.length), 0, arr.length - 1);
      return arr[idx] ?? 0.5;
    };
    return {
      track: t,
      rate,
      syncErrorPercent: Math.abs(a.bpm * rate - targetBpm) / targetBpm * 100,
      semitones: 0,
      duration,
      u0,
      pu,
      bandEnergy: (u: number, band: 'energy' | 'low' | 'high') => sample(
        band === 'low' ? a.beatMap.lowCurve : band === 'high' ? a.beatMap.highCurve : a.beatMap.energyCurve,
        u,
      ),
    };
  });
  return {
    infos,
    targetBpm,
    excludedTrackIds: ready.filter((track) => !selectedIds.has(track.id)).map((track) => track.id),
  };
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
    case 'smooth':
      return clamp(0.3 + 0.35 * Math.sin(p * Math.PI), 0.2, 0.8);
    case 'club':
    default: {
      const peak = 0.7;
      return clamp(p <= peak ? 0.22 + 0.78 * (p / peak) : 1 - 0.35 * ((p - peak) / (1 - peak)), 0.15, 1);
    }
  }
}

/** Deterministic beam search over track order: tempo continuity and the style's
 *  musical energy arc. A variation index selects another strong arrangement. */
function stableHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return hash >>> 0;
}

function orderTracks(infos: PreparedInfo[], settings: MixSettings, variation: number): PreparedInfo[] {
  const n = infos.length;
  if (n <= 1) return infos;
  if (n === 2) return variation % 2 === 0 ? infos : [...infos].reverse();
  const costEdge = (a: PreparedInfo, b: PreparedInfo) => {
    const harm = 0; // no harmonic ordering: audio must stay at original keys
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
  // Keep the best-ranked arrangements for useful, repeatable alternate versions.
  const candidateCount = Math.min(16, beam.length);
  const rank = variation === 0 ? 0 : 1 + ((variation - 1) % Math.max(1, candidateCount - 1));
  return beam[rank].seq.map((i) => infos[i]);
}

/** Picks a bar-aligned in-point whose musical bars coincide with the global grid. */
function pickInPoint(
  info: PreparedInfo,
  targetEnergy: number,
  gridBar: number,
  preferDrop: boolean,
  desiredPlaySeconds: number,
  variation: number,
  section: number,
): number {
  const bar = 4 * info.pu;
  // Don't select an entry point that strands too little source audio to meet
  // the requested section length. Short tracks still start as early as possible.
  const sourceToKeep = Math.min(
    Math.max(0, info.duration - info.u0),
    Math.max(50 * info.rate, desiredPlaySeconds * info.rate),
  );
  const maxIn = Math.max(info.u0, info.duration - sourceToKeep);
  const a = info.track.analysis!;
  const dropU = (a.beatMap.dropAt / a.duration) * info.duration;
  const introU = (a.beatMap.introEnd / a.duration) * info.duration;
  const outroU = (a.beatMap.outroStart / a.duration) * info.duration;

  const candidates: Array<{ u: number; score: number }> = [];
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
    score -= 0.12 * ((u - info.u0) / Math.max(1, maxIn - info.u0));
    candidates.push({ u, score });
  }
  if (candidates.length === 0) return info.u0;
  candidates.sort((a, b) => b.score - a.score);
  const bestScore = candidates[0].score;
  const nearBest = candidates.filter((candidate) => candidate.score >= bestScore - 0.12);
  const offset = variation === 0
    ? 0
    : (variation + stableHash(info.track.id) + section) % nearBest.length;
  return nearBest[offset].u;
}

export function buildLayeredMixPlan(tracks: Track[], settings: MixSettings, variation = 0): MixPlan {
  const ready = tracks.filter((t) => t.analysis && t.buffer);
  if (ready.length < 1) {
    return {
      layers: [], events: [], totalDuration: 0, targetDuration: settings.targetMinutes * 60, targetBpm: 120,
      beatLockErrorPercent: 0, excludedTrackIds: [], transitionExcludedTrackIds: [],
      energyCurve: [], maxSimultaneous: 0,
      transitionBeats: 0, layerCount: 0,
    };
  }

  const { infos, targetBpm, excludedTrackIds } = createPreparedInfos(ready);
  const normalizedVariation = Math.max(0, Math.floor(variation));
  const allOrdered = orderTracks(infos, settings, normalizedVariation);
  let ordered = allOrdered;
  const P = 60 / targetBpm;
  const transitionBeats = settings.transition;
  const targetSec = settings.targetMinutes * 60;
  const bar = 4 * P;
  const crossDur = ordered.length > 1 ? transitionBeats * P : 0;
  // Long transitions require enough time between entries to keep the mix at
  // two decks maximum. If necessary, choose a spaced subset and loop those decks.
  let safeTrackCount = ordered.length;
  while (safeTrackCount > 2) {
    const sectionLength = (targetSec + (safeTrackCount - 2) * crossDur - settings.outroSeconds) / safeTrackCount;
    if (sectionLength >= 2 * crossDur + P) break;
    safeTrackCount--;
  }
  if (safeTrackCount < ordered.length) {
    const sourceOrder = ordered;
    ordered = Array.from({ length: safeTrackCount }, (_, i) =>
      sourceOrder[Math.round((i * (sourceOrder.length - 1)) / Math.max(1, safeTrackCount - 1))],
    );
  }
  const selectedTrackIds = new Set(ordered.map((info) => info.track.id));
  const transitionExcludedTrackIds = allOrdered
    .filter((info) => !selectedTrackIds.has(info.track.id))
    .map((info) => info.track.id);
  const n = ordered.length;
  const activeCrossDur = n > 1 ? transitionBeats * P : 0;
  // Account for overlaps and the final outro so the planned timeline lands on
  // the requested total rather than adding transition/outro time on top.
  const idealPlay = Math.max(0, (targetSec + Math.max(0, n - 2) * activeCrossDur - settings.outroSeconds) / n);

  const runs: DeckRun[] = [];
  const events: MixEvent[] = [];
  const trackNames = (ids: string[]) => ids.map((id) => ready.find((t) => t.id === id)?.name ?? 'Track');

  // First deck: begin on the first track's intro, aligned to global bar 0
  const first = ordered[0];
  const firstIn = pickInPoint(first, arcTarget(0, settings.style), 0, false, idealPlay, normalizedVariation, 0);
  const firstFadeIn = Math.min(settings.introSeconds, (first.duration - firstIn) / first.rate * 0.35);
  runs.push({
    info: first, startAt: 0, endAt: 0, inAt: firstIn,
    looped: false,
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
    const desiredCross = prev.startAt + idealPlay - activeCrossDur;
    let crossStart = Math.round(desiredCross / bar) * bar;
    if (i === 1) {
      const latestStart = Math.max(prev.startAt, targetSec - activeCrossDur - settings.outroSeconds);
      const earliestStart = Math.min(latestStart, prev.startAt + Math.min(firstFadeIn + 1, idealPlay));
      crossStart = clamp(crossStart, earliestStart, latestStart);
      crossStart = Math.round(crossStart / bar) * bar;
      if (crossStart > latestStart) crossStart = Math.floor(latestStart / bar) * bar;
      if (crossStart < earliestStart) crossStart = Math.ceil(earliestStart / bar) * bar;
    } else {
      crossStart = Math.max(crossStart, prev.startAt + activeCrossDur);
      crossStart = Math.ceil(crossStart / bar) * bar;
    }
    crossStart = Math.round(crossStart / P) * P; // exact beat-grid alignment

    const cross = activeCrossDur;
    const crossEnd = crossStart + cross;
    const gridBar = Math.round(crossStart / P);
    const desiredPlay = idealPlay + (i === n - 1 ? activeCrossDur + settings.outroSeconds : 0);
    const inAt = pickInPoint(
      cur,
      arcTarget(i / (n - 1), settings.style),
      gridBar,
      settings.style === 'peak' || settings.style === 'club',
      desiredPlay,
      normalizedVariation,
      i,
    );
    const swapOffset = Math.round((cross * 0.62) / P) * P;
    const bassSwapAt = crossStart + clamp(swapOffset, cross * 0.3, cross * 0.8);

    prev.endAt = crossEnd;
    prev.fadeOut = cross;
    prev.outroSweep = false;
    prev.bassSwapOut = true;
    prev.bassSwapAt = bassSwapAt;
    markLoopIfNeeded(prev);

    runs.push({
      info: cur, startAt: crossStart, endAt: 0, inAt,
      looped: false,
      fadeIn: cross, fadeOut: 0, introSweep: false, outroSweep: false,
      bassSwapIn: true, bassSwapOut: false, bassSwapAt,
    });

    const names = trackNames([prev.info.track.id, cur.track.id]);
    const harmonicDetail = 'beat-matched blend';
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
  const lastPlay = Math.max(0, targetSec - last.startAt);
  last.endAt = last.startAt + lastPlay;
  last.fadeOut = Math.min(settings.outroSeconds, lastPlay * 0.3);
  last.outroSweep = true;
  markLoopIfNeeded(last);
  events.push({
    kind: 'outro', at: last.endAt - last.fadeOut, label: `Outro · ${last.info.track.name}`,
    detail: 'Filter close & fade out', trackIds: [last.info.track.id], activeCount: 1, section: n,
  });

  runs.forEach((run, index) => {
    if (!run.looped) return;
    const loopAt = run.startAt + (run.loopEnd! - run.inAt) / run.info.rate;
    const active = runs.filter((other) => loopAt >= other.startAt && loopAt <= other.endAt);
    events.push({
      kind: 'loop',
      at: Math.min(loopAt, run.endAt),
      label: `Phrase loop · ${run.info.track.name}`,
      detail: `Beat-locked ${Math.round((run.loopEnd! - run.inAt) / (60 / run.info.track.analysis!.bpm) / 4)}-bar phrase reused to meet target`,
      trackIds: active.map((other) => other.info.track.id),
      activeCount: Math.max(1, active.length),
      section: index,
    });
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
  const layers: MixLayer[] = runs.map((r, i) => {
    // Match the exact selected material (or its repeated phrase), not the
    // whole source file, so a quiet/loud section does not jump at handover.
    const sourceNeeded = Math.max(0, (r.endAt - r.startAt) * r.info.rate);
    const sourceToMeasure = r.looped && r.loopEnd !== undefined
      ? r.loopEnd - r.inAt
      : Math.min(sourceNeeded, r.info.duration - r.inAt);
    const gain = loudnessGain(r.info.track.buffer, r.inAt, r.inAt + sourceToMeasure);
    return {
      id: `${r.info.track.id}-${i}`,
      trackId: r.info.track.id,
      startAt: Math.round(r.startAt * 1000) / 1000,
      endAt: Math.round(r.endAt * 1000) / 1000,
      inAt: Math.round(r.inAt * 1000) / 1000,
      rate: Math.round(r.info.rate * 1000000) / 1000000,
      looped: r.looped,
      loopEnd: r.loopEnd !== undefined ? Math.round(r.loopEnd * 1000) / 1000 : undefined,
      band: 'full',
      gain: Math.round(gain * 1000) / 1000,
      fadeIn: Math.round(r.fadeIn * 1000) / 1000,
      fadeOut: Math.round(r.fadeOut * 1000) / 1000,
      introSweep: r.introSweep,
      outroSweep: r.outroSweep,
      bassSwapIn: r.bassSwapIn,
      bassSwapOut: r.bassSwapOut,
      bassSwapAt: r.bassSwapAt !== undefined ? Math.round(r.bassSwapAt * 1000) / 1000 : undefined,
    };
  });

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
    layers, events, totalDuration, targetDuration: targetSec, targetBpm,
    beatLockErrorPercent: Math.max(0, ...ordered.map((info) => info.syncErrorPercent)),
    excludedTrackIds,
    transitionExcludedTrackIds,
    energyCurve, maxSimultaneous: n > 1 ? 2 : 1, transitionBeats, layerCount: layers.length,
  };
}

function crossBeatsFromSec(sec: number, period: number): number {
  return Math.max(1, Math.round(sec / period));
}

export function makeSeamlessLoopBuffer(
  context: OfflineAudioContext,
  source: AudioBuffer,
  loopStart: number,
  loopEnd: number,
): AudioBuffer | null {
  const sampleRate = source.sampleRate;
  const startSample = clamp(Math.round(loopStart * sampleRate), 0, source.length - 1);
  const endSample = clamp(Math.round(loopEnd * sampleRate), startSample + 1, source.length);
  const periodSamples = endSample - startSample;
  // Use up to a 10ms equal-power seam blend, retaining the exact beat-loop
  // period by taking the crossfade pre-roll from just before the loop's downbeat.
  const fadeSamples = Math.min(Math.round(sampleRate * 0.01), startSample, Math.floor(periodSamples / 8));
  if (fadeSamples < 2) return null;

  const loop = context.createBuffer(source.numberOfChannels, periodSamples, sampleRate);
  const copyLength = periodSamples - fadeSamples;
  for (let channel = 0; channel < source.numberOfChannels; channel++) {
    const input = source.getChannelData(channel);
    const output = loop.getChannelData(channel);
    output.set(input.subarray(startSample, endSample - fadeSamples), 0);
    for (let i = 0; i < fadeSamples; i++) {
      const x = i / (fadeSamples - 1);
      const tail = input[endSample - fadeSamples + i];
      const head = input[startSample - fadeSamples + i];
      output[copyLength + i] = tail * Math.cos((x * Math.PI) / 2) + head * Math.sin((x * Math.PI) / 2);
    }
  }
  return loop;
}

/**
 * Offline render with professional, transparent processing:
 *  - No time-stretch (WSOLA removed; audio must stay pristine)
 *  - Loudness-matched decks, equal-power fades, smooth EQ bass swap
 *  - Gentle sub sonics filter + light glue compression + peak normalisation
 */
export async function renderLayeredMix(
  tracks: Track[],
  plan: MixPlan,
  onProgress?: (p: number) => void,
): Promise<AudioBuffer> {
  const sampleRate = 44100;
  const length = Math.max(1, Math.ceil(plan.totalDuration * sampleRate));
  const offline = new OfflineAudioContext(2, length, sampleRate);

  // One shared neutral master EQ is applied after every deck. Deck-specific
  // filters below are temporary transition cues; active decks share the same
  // passband during normal playback.
  const masterEq = offline.createBiquadFilter();
  masterEq.type = 'highpass';
  masterEq.frequency.value = 26;
  masterEq.Q.value = 0.707;

  const glue = offline.createDynamicsCompressor();
  glue.threshold.value = -12;
  glue.knee.value = 18;
  glue.ratio.value = 2;
  glue.attack.value = 0.015;
  glue.release.value = 0.22;

  const masterTrim = offline.createGain();
  masterTrim.gain.value = 0.9;

  masterEq.connect(glue);
  glue.connect(masterTrim);
  masterTrim.connect(offline.destination);

  const trackMap = new Map(tracks.map((t) => [t.id, t]));
  const preparedCache = new Map<string, AudioBuffer>();
  const loopCache = new Map<string, AudioBuffer | null>();
  const getPrepared = async (trackId: string): Promise<AudioBuffer | null> => {
    if (preparedCache.has(trackId)) return preparedCache.get(trackId)!;
    const t = trackMap.get(trackId);
    if (!t?.buffer) return null;
    // No time-stretch: every deck uses its original buffer (WSOLA was removed
    // because it produced vocoder-like artifacts).
    const buf = t.buffer;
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
    let playbackBuffer = buffer;
    let playbackOffset = layer.inAt;
    let loopStart = layer.inAt;
    let loopEnd = layer.loopEnd;
    if (layer.looped && layer.loopEnd !== undefined) {
      const cacheKey = `${layer.trackId}:${layer.inAt}:${layer.loopEnd}`;
      let loopBuffer = loopCache.get(cacheKey);
      if (loopBuffer === undefined) {
        loopBuffer = makeSeamlessLoopBuffer(offline, buffer, layer.inAt, layer.loopEnd);
        loopCache.set(cacheKey, loopBuffer);
      }
      if (loopBuffer) {
        playbackBuffer = loopBuffer;
        playbackOffset = 0;
        loopStart = 0;
        loopEnd = loopBuffer.duration;
      }
    }
    source.buffer = playbackBuffer;
    source.playbackRate.value = layer.rate;
    if (layer.looped && layer.loopEnd !== undefined) {
      source.loop = true;
      source.loopStart = loopStart;
      source.loopEnd = loopEnd!;
    }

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
    gain.connect(masterEq);

    const start = Math.max(0, layer.startAt);
    const dur = Math.max(0.1, layer.endAt - layer.startAt);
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

    source.start(start, playbackOffset);
    source.stop(start + dur);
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
export function scheduleEqualPower(param: AudioParam, start: number, duration: number, dir: 'in' | 'out', max: number) {
  if (duration <= 0.01) {
    param.setValueAtTime(dir === 'in' ? max : 0.0001, start);
    return;
  }
  const steps = clamp(Math.ceil(duration * 24), 24, 3072);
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
