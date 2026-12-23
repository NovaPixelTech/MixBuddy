import MusicTempo from 'music-tempo';
import { Mp3Encoder } from '@breezystack/lamejs';
import type { BeatMap, MixPlan, MixPlanItem, MixSettings, Track, TrackAnalysis, TransitionPart } from '../types';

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

/**
 * Full beat + atmosphere analysis of a decoded audio buffer.
 * Runs entirely on-device using Web Audio / PCM math, no uploads.
 */
export function analyzeBuffer(buffer: AudioBuffer): TrackAnalysis {
  const duration = buffer.duration;
  const sampleRate = buffer.sampleRate;
  const channels = buffer.numberOfChannels;
  const length = buffer.length;

  // Downmix to mono
  const mono = new Float32Array(length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < length; i++) mono[i] += data[i] / channels;
  }

  // --- Tempo detection (decimate to ~22kHz so MusicTempo's 100fps frame model stays exact) ---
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

  // --- Onset / energy envelope ---
  // 50ms hop gives good beat resolution without huge arrays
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

  // --- Beat phase: find the offset (0..beatPeriod) aligned with onsets ---
  const period = 60 / bpm;
  let bestPhase = 0;
  let bestScore = -Infinity;
  const phaseSteps = 40;
  for (let s = 0; s < phaseSteps; s++) {
    const cand = (s / phaseSteps) * period;
    let score = 0;
    for (let t = cand; t < duration; t += period) {
      const idx = Math.min(frames - 1, Math.floor(t / hopSec));
      score += onset[idx] + rms[idx] * 0.25;
    }
    if (score > bestScore) {
      bestScore = score;
      bestPhase = cand;
    }
  }

  const beatTimes: number[] = [];
  for (let t = bestPhase; t < duration; t += period) beatTimes.push(Math.round(t * 1000) / 1000);

  // --- Energy curve (64 buckets, normalized) ---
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

  // --- Drop / intro / outro detection from smoothed energy ---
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

  const beatMap: BeatMap = {
    bpm,
    phase: Math.round(bestPhase * 1000) / 1000,
    beatTimes,
    energyCurve,
    dropAt: Math.round(dropAt * 10) / 10,
    introEnd: Math.round(introEnd * 10) / 10,
    outroStart: Math.round(outroStart * 10) / 10,
  };

  return {
    bpm,
    energy,
    brightness,
    duration,
    mood: describeMood(energy, brightness, bpm),
    beatMap,
  };
}

function describeMood(energy: number, brightness: number, bpm: number): string {
  if (energy < 0.35 && brightness < 0.4) return 'Deep & mellow';
  if (energy < 0.45) return 'Warm & laid-back';
  if (brightState(brightness) && energy > 0.7) return 'Euphoric & bright';
  if (bpm > 128 && energy > 0.6) return 'Driving club';
  if (brightness < 0.35) return 'Dark & bassy';
  return 'Groovy & upbeat';
}

function brightState(b: number) { return b > 0.55; }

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

/**
 * Builds a beat-matched DJ set plan.
 * - Orders tracks by energy arc, BPM compatibility and atmosphere (brightness)
 * - Tempo-matches adjacent tracks via playbackRate (within +/-8%, subtle pitch)
 * - Snaps every entry point to the incoming track's beat grid so downbeats
 *   land exactly on the outgoing track's beat grid at every crossfade
 * - Includes dedicated intro and outro parts plus EQ/filter sweeps
 */
export function buildMixPlan(tracks: Track[], settings: MixSettings): MixPlan {
  const ready = tracks.filter((t) => t.analysis && t.buffer);
  if (ready.length === 0) return { items: [], parts: [], totalDuration: 0, avgBpm: 120, energyCurve: [] };

  const ordered = orderTracks(ready, settings.style);
  const n = ordered.length;
  const avgBpm = ordered.reduce((a, t) => a + t.analysis!.bpm, 0) / n;

  const crossBeats = settings.style === 'smooth' ? 16 : settings.style === 'club' ? 8 : 4;
  const crossDur = crossBeats * (60 / avgBpm); // mix-time overlap
  const targetSec = settings.targetMinutes * 60;
  const idealPlay = (targetSec + Math.max(0, n - 1) * crossDur) / n;

  const items: MixPlanItem[] = [];
  const parts: TransitionPart[] = [];
  const energyCurve: number[] = [];

  for (let i = 0; i < n; i++) {
    const t = ordered[i];
    const a = t.analysis!;
    const bm = a.beatMap;
    const period = 60 / a.bpm;

    let startAt = 0;
    let rate = 1;
    let inAt = 0;
    let fadeIn = settings.introSeconds;
    const isFirst = i === 0;
    const isLast = i === n - 1;

    if (isFirst) {
      // Begin on the first detected downbeat after a short lead-in
      inAt = snapToBeat(Math.min(2, a.duration * 0.1), bm.phase, period, 0, a.duration * 0.5);
      fadeIn = Math.min(settings.introSeconds, (a.duration - inAt) * 0.35);
      parts.push({ kind: 'intro', toTrackId: t.id, startAt: 0, duration: fadeIn, beats: Math.round(fadeIn / (60 / a.bpm)) });
    } else {
      const prev = items[i - 1];
      const prevTrack = ordered[i - 1];
      const prevPeriod = 60 / prev.effectiveBpm;
      const prevPhaseMix = prevTrack.analysis!.beatMap.phase / prev.playbackRate;

      // 1. Tempo match: bring incoming BPM to outgoing effective BPM
      rate = clamp(prev.effectiveBpm / a.bpm, 0.92, 1.08);

      // 2. Find the crossfade start, snapped to the outgoing beat grid
      const prevEnd = prev.startAt + (prev.outAt - prev.inAt) / prev.playbackRate;
      const desiredCross = prevEnd - crossDur;
      const beatStart = prev.startAt + prevPhaseMix;
      let crossStart = beatStart + Math.round((desiredCross - beatStart) / prevPeriod) * prevPeriod;
      crossStart = clamp(crossStart, prev.startAt + 1.5, Math.max(prev.startAt + 1.5, prevEnd - 2));

      // 3. Ensure outgoing track lasts through the entire crossfade
      const actualCross = Math.min(crossDur, Math.max(1.5, prevEnd - crossStart));
      const neededPrevOut = prev.inAt + (crossStart + actualCross - prev.startAt) * prev.playbackRate;
      prev.outAt = Math.min(prevTrack.analysis!.duration, Math.max(prev.outAt, neededPrevOut));
      prev.fadeOut = actualCross;
      prev.filterOut = true;

      startAt = crossStart;
      fadeIn = actualCross;

      // 4. Choose an incoming entry point near the track's drop / active part,
      //    snapped to the incoming beat grid so downbeats lock on crossStart.
      const preferred = settings.style === 'energetic'
        ? Math.min(a.duration * 0.4, Math.max(bm.introEnd, bm.dropAt - 4))
        : settings.style === 'smooth'
          ? Math.max(bm.introEnd, a.duration * 0.1)
          : Math.max(bm.introEnd * 0.8, a.duration * 0.12);
      inAt = snapToBeat(preferred, bm.phase, period, 0, Math.max(0, a.duration - 15));

      parts.push({
        kind: 'crossfade',
        fromTrackId: prevTrack.id,
        toTrackId: t.id,
        startAt: crossStart,
        duration: actualCross,
        beats: Math.round(actualCross / prevPeriod),
      });
    }

    const playMix = isLast
      ? idealPlay + crossDur + settings.outroSeconds
      : idealPlay + (isFirst ? settings.introSeconds * 0.4 : crossDur);
    const availableMix = (a.duration - inAt) / rate;
    const outAt = isFirst
      ? Math.min(a.duration, inAt + Math.min(playMix, availableMix) * rate)
      : Math.min(a.duration, inAt + Math.min(playMix, availableMix) * rate);

    const effectiveBpm = Math.round(a.bpm * rate * 10) / 10;
    const fadeOut = isLast
      ? Math.min(settings.outroSeconds, Math.max(2, (outAt - inAt) / rate * 0.25))
      : crossDur;

    if (isLast) {
      parts.push({ kind: 'outro', fromTrackId: t.id, startAt: startAt + (outAt - inAt) / rate - fadeOut, duration: fadeOut, beats: Math.round(fadeOut / (60 / effectiveBpm)) });
    }

    items.push({
      trackId: t.id,
      role: isFirst ? 'intro' : isLast ? 'outro' : 'main',
      startAt,
      inAt,
      outAt,
      playbackRate: Math.round(rate * 10000) / 10000,
      effectiveBpm,
      fadeIn,
      fadeOut,
      filterIn: true,
      filterOut: true,
    });
    energyCurve.push(a.energy);
  }

  const totalDuration = items.reduce((max, it) => Math.max(max, it.startAt + (it.outAt - it.inAt) / it.playbackRate), 0);
  return { items, parts, totalDuration, avgBpm: Math.round(avgBpm * 10) / 10, energyCurve };
}

function snapToBeat(target: number, phase: number, period: number, min: number, max: number): number {
  if (period <= 0) return clamp(target, min, max);
  const k = Math.round((target - phase) / period);
  return clamp(phase + k * period, min, Math.max(min, max));
}

function orderTracks(tracks: Track[], style: MixSettings['style']): Track[] {
  const withA = tracks.map((t) => ({ t, a: t.analysis! }));
  const n = withA.length;
  if (n < 2) return withA.map((x) => x.t);

  if (style === 'smooth') {
    // Gradual tempo + brightness climb for a seamless flowing set
    withA.sort((x, y) => x.a.bpm - y.a.bpm || x.a.brightness - y.a.brightness);
    return withA.map((x) => x.t);
  }

  if (style === 'energetic') {
    // Start with a hook, peak early and stay high
    withA.sort((x, y) => x.a.energy - y.a.energy || x.a.bpm - y.a.bpm);
    const peak = Math.floor(n * 0.65);
    const indices = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const score = (i: number) => (i <= peak ? -i / Math.max(1, peak) : -1 + ((i - peak) / Math.max(1, n - peak)) * 0.4);
      return score(a) - score(b);
    });
    return indices.map((i) => withA[i].t);
  }

  // Club: energy arc with peak around 70%, then a slight cool-down
  withA.sort((x, y) => x.a.energy - y.a.energy || x.a.bpm - y.a.bpm);
  const peak = Math.floor(n * 0.7);
  const indices = Array.from({ length: n }, (_, i) => i).sort((a, b) => arcTarget(a, n, peak) - arcTarget(b, n, peak));
  const seq = indices.map((i) => withA[i]);

  // BPM-continuity pass: swap adjacent tracks if it reduces tempo jumps
  // without breaking the energy progression
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 1; i < seq.length - 1; i++) {
      const curCost = Math.abs(seq[i].a.bpm - seq[i - 1].a.bpm) + Math.abs(seq[i + 1].a.bpm - seq[i].a.bpm);
      const swapCost = Math.abs(seq[i + 1].a.bpm - seq[i - 1].a.bpm) + Math.abs(seq[i].a.bpm - seq[i + 1].a.bpm);
      if (swapCost + 6 < curCost && Math.abs(seq[i].a.energy - seq[i + 1].a.energy) < 0.18) {
        [seq[i], seq[i + 1]] = [seq[i + 1], seq[i]];
      }
    }
  }
  return seq.map((x) => x.t);
}

function arcTarget(i: number, n: number, peak: number): number {
  if (n <= 1) return 0.5;
  if (i <= peak) return i / Math.max(1, peak);
  return 1 - ((i - peak) / Math.max(1, n - 1 - peak)) * 0.35;
}

/**
 * Renders the DJ mix offline with:
 * - Beat-matched playback rates
 * - Equal-power crossfades
 * - DJ EQ/filter sweeps (bass swap on transitions, filter opening on intro, closing on outro)
 * - Master glue compression
 */
export async function renderMix(
  tracks: Track[],
  plan: MixPlan,
  onProgress?: (p: number) => void,
): Promise<AudioBuffer> {
  const sampleRate = 44100;
  const channels = 2;
  const length = Math.ceil((plan.totalDuration + 2) * sampleRate);
  const offline = new OfflineAudioContext(channels, length, sampleRate);

  const master = offline.createDynamicsCompressor();
  master.threshold.value = -6;
  master.knee.value = 12;
  master.ratio.value = 4;
  master.attack.value = 0.005;
  master.release.value = 0.18;

  const makeup = offline.createGain();
  makeup.gain.value = 1.08;
  master.connect(makeup);
  makeup.connect(offline.destination);

  const trackMap = new Map(tracks.map((t) => [t.id, t]));

  for (let idx = 0; idx < plan.items.length; idx++) {
    const item = plan.items[idx];
    const t = trackMap.get(item.trackId);
    if (!t || !t.buffer) continue;

    const source = offline.createBufferSource();
    source.buffer = t.buffer;
    source.playbackRate.value = item.playbackRate;

    const lowpass = offline.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 20000;
    lowpass.Q.value = 0.8;

    const highpass = offline.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 20;
    highpass.Q.value = 0.7;

    const gain = offline.createGain();

    source.connect(lowpass);
    lowpass.connect(highpass);
    highpass.connect(gain);
    gain.connect(master);

    const start = item.startAt;
    const dur = Math.max(0.1, (item.outAt - item.inAt) / item.playbackRate);
    const fadeIn = Math.min(item.fadeIn, dur * 0.45);
    const fadeOut = Math.min(item.fadeOut, dur * 0.45);

    // Equal-power gain curves
    scheduleEqualPower(gain.gain, start, fadeIn, 'in');
    scheduleEqualPower(gain.gain, start + dur - fadeOut, fadeOut, 'out');

    // Intro filter sweep (opens from muffled to full)
    if (item.role === 'intro' && fadeIn > 1) {
      lowpass.frequency.setValueAtTime(900, start);
      lowpass.frequency.exponentialRampToValueAtTime(20000, start + fadeIn);
    }

    // Crossfade bass-swap: outgoing cuts lows, incoming brings lows in
    if (item.filterIn && item.role !== 'intro' && fadeIn > 0.5) {
      highpass.frequency.setValueAtTime(220, start);
      highpass.frequency.exponentialRampToValueAtTime(20, start + fadeIn * 0.9);
      lowpass.frequency.setValueAtTime(650, start);
      lowpass.frequency.exponentialRampToValueAtTime(20000, start + fadeIn);
    }

    if (item.filterOut && fadeOut > 0.5 && item.role !== 'outro') {
      highpass.frequency.setValueAtTime(20, start + dur - fadeOut);
      highpass.frequency.exponentialRampToValueAtTime(240, start + dur - fadeOut * 0.2);
    }

    // Outro: slow filter close + fade
    if (item.role === 'outro' && fadeOut > 1) {
      lowpass.frequency.setValueAtTime(20000, start + dur - fadeOut);
      lowpass.frequency.exponentialRampToValueAtTime(550, start + dur);
    }

    source.start(start, item.inAt, (item.outAt - item.inAt));
    onProgress?.(((idx + 1) / plan.items.length) * 0.85);
  }

  const rendered = await offline.startRendering();
  onProgress?.(1);
  return rendered;
}

/** 24-step linear approximation of an equal-power (cos/sin) fade, safe with other automation. */
function scheduleEqualPower(param: AudioParam, start: number, duration: number, dir: 'in' | 'out') {
  if (duration <= 0.01) {
    param.setValueAtTime(dir === 'in' ? 1 : 0, start);
    return;
  }
  const steps = 24;
  for (let i = 0; i <= steps; i++) {
    const x = i / steps;
    const v = dir === 'in' ? Math.sin(x * Math.PI / 2) : Math.cos(x * Math.PI / 2);
    param.linearRampToValueAtTime(Math.max(0.0001, Math.min(1, v)), start + x * duration);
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

  const channelData: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) channelData.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < samples; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = clamp(channelData[c][i], -1, 1);
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}
