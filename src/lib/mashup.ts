import type { MixEvent, Track } from '../types';
import { audioBufferToMp3, clamp, loudnessGain, makeSeamlessLoopBuffer, scheduleEqualPower } from './audio';
import { areKeysCompatible } from './key';

export type MashupSampleBeats = 16 | 32 | 64 | 128;
export type MashupStyle = 'harmonic' | 'energy' | 'vocal-forward' | 'peak';
export type MashupSettings = {
  sampleBeats: MashupSampleBeats;
  style: MashupStyle;
};

export type MashupBand = 'full' | 'body' | 'bass' | 'mid' | 'high';
export type MashupRole = 'foundation' | 'hook' | 'texture' | 'accent';

export type MashupEqChange = {
  at: number; // mashup timeline seconds
  band: MashupBand;
};

export type MashupLayer = {
  id: string;
  trackId: string;
  role: MashupRole;
  startAt: number;
  endAt: number;
  inAt: number; // bar-aligned seconds into the original source buffer
  rate: number; // pitch-fader playbackRate (no time-stretch, no key change)
  gain: number;
  band: MashupBand;
  eqChanges: MashupEqChange[];
  fadeIn: number;
  fadeOut: number;
  looped: boolean;
  loopEnd?: number;
};

export type MashupSection = {
  label: string;
  startAt: number;
  endAt: number;
  intensity: number;
};

export type MashupPlan = {
  layers: MashupLayer[];
  events: MixEvent[];
  sections: MashupSection[];
  totalDuration: number;
  targetBpm: number;
  sampleBeats: MashupSampleBeats;
  style: MashupStyle;
  energyCurve: number[];
  maxSimultaneous: number;
  harmonyNotes: string[];
  excludedTrackIds: string[];
  selectedTrackIds: string[];
  blockCount: number;
  variation: number;
};

const BAND_FILTERS: Record<MashupBand, { hp: number; lp: number }> = {
  full: { hp: 26, lp: 20000 },
  body: { hp: 26, lp: 6500 },
  bass: { hp: 26, lp: 260 },
  mid: { hp: 220, lp: 18000 },
  high: { hp: 3200, lp: 18000 },
};

const MAX_CAST = 12;
const MAX_SIMULTANEOUS = 4;

type PhraseChoice = {
  start: number; // bar-aligned source seconds
  climaxAt: number; // strongest moment inside the phrase's first half
  score: number;
  energy: number;
  low: number;
  high: number;
};

function sampleCurve(curve: number[], time: number, duration: number, fallback = 0.5): number {
  if (!curve.length || duration <= 0) return fallback;
  const index = clamp(Math.floor((time / duration) * curve.length), 0, curve.length - 1);
  return curve[index] ?? fallback;
}

function phraseStats(track: Track, start: number, phrase: number) {
  const a = track.analysis!;
  const duration = a.duration;
  let energy = 0;
  let low = 0;
  let high = 0;
  let peak = 0;
  let peakTime = start + phrase * 0.25;
  const steps = 12;
  let measured = 0;
  for (let i = 0; i < steps; i++) {
    const t = start + ((i + 0.5) / steps) * phrase;
    if (t >= duration) break;
    measured++;
    const e = sampleCurve(a.beatMap.energyCurve, t, duration, a.energy);
    energy += e;
    low += sampleCurve(a.beatMap.lowCurve, t, duration, a.bands.low);
    high += sampleCurve(a.beatMap.highCurve, t, duration, a.bands.high);
    if (i < steps / 2 && e > peak) {
      peak = e;
      peakTime = t;
    }
  }
  const count = Math.max(1, measured);
  return {
    energy: energy / count,
    low: low / count,
    high: high / count,
    climaxAt: peakTime,
  };
}

/**
 * Finds the strongest bar-aligned phrase of `beats` length, weighting the
 * drop/climax position, tension-to-release onset, intensity and the frequency
 * role it will play. Uses the existing beat phase so every cut lands on-grid.
 */
function pickPhrase(
  track: Track,
  beats: number,
  role: MashupRole,
  variation: number,
): PhraseChoice {
  const a = track.analysis!;
  const period = 60 / a.bpm;
  const bar = 4 * period;
  const phrase = beats * period;
  const phase = a.beatMap.phase;
  const introEnd = a.beatMap.introEnd;
  const outroStart = a.beatMap.outroStart;
  const dropAt = a.beatMap.dropAt;

  const candidates: PhraseChoice[] = [];
  const maxStart = Math.max(phase, a.duration - bar);
  for (let u = phase; u <= maxStart + 0.01; u += bar) {
    const stats = phraseStats(track, u, phrase);
    const coverage = clamp((a.duration - u) / phrase, 0, 1);
    let score = stats.energy * 1.35;
    if (role === 'foundation') score += stats.low * 0.65;
    else if (role === 'hook') score += stats.high * 0.55 + a.brightness * 0.3;
    else score += stats.high * 0.85;

    // Reward a phrase whose first quarter contains the track's drop / climax,
    // and whose energy rises sharply from the bars immediately before it.
    const dropDist = Math.abs(dropAt - (u + phrase * 0.22)) / Math.max(1, a.duration * 0.16);
    score += 0.42 * Math.exp(-dropDist * dropDist);
    const before = phraseStats(track, Math.max(phase, u - phrase), phrase).energy;
    score += clamp((stats.energy - before) * 0.95, -0.2, 0.35);
    if (u < introEnd * 0.65) score -= 0.28;
    if (u > outroStart - phrase * 0.25) score -= 0.45;
    score -= (1 - coverage) * 0.9;
    score += 0.02 * Math.sin((u / Math.max(1, bar)) * 1.7); // deterministic phrase tie-break
    candidates.push({ start: u, climaxAt: stats.climaxAt, score, energy: stats.energy, low: stats.low, high: stats.high });
  }
  if (candidates.length === 0) {
    const stats = phraseStats(track, phase, phrase);
    return { start: phase, score: 0, ...stats };
  }
  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0].score;
  const nearBest = candidates.filter((c) => c.score >= top - 0.09);
  return nearBest[(Math.max(0, variation) + Math.round(phase / bar)) % nearBest.length];
}

function stableIndex(seed: string, variation: number, length: number): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  return (Math.max(0, variation) + (hash >>> 0)) % Math.max(1, length);
}

function castScore(track: Track, style: MashupStyle, ready: Track[]): number {
  const a = track.analysis!;
  const compatible = ready.filter((other) => other.id !== track.id && areKeysCompatible(a.key, other.analysis!.key)).length;
  switch (style) {
    case 'harmonic':
      return compatible * 2.4 + a.key.confidence * 0.9 + a.energy * 0.25;
    case 'vocal-forward':
      return a.brightness * 1.5 + a.bands.high * 0.8 + compatible * 0.6 + a.energy * 0.4;
    case 'peak':
      return a.energy * 1.6 + a.bpm / 140 + a.bands.low * 0.5;
    case 'energy':
    default:
      return a.energy * 1.4 + compatible * 0.7 + a.brightness * 0.4;
  }
}

function chooseTargetBpm(cast: Track[]): number {
  const bpms = cast.map((t) => t.analysis!.bpm);
  const sorted = [...bpms].sort((a, b) => a - b);
  const center = sorted[Math.floor(sorted.length / 2)] ?? 120;
  const candidates = [...new Set([
    center,
    ...bpms,
    ...bpms.flatMap((bpm) => [bpm * 0.96, bpm * 1.04]),
  ])];
  let bestGroup = cast;
  let bestBpm = center;
  let bestCount = 0;
  let bestDist = Infinity;
  for (const candidate of candidates) {
    const group = cast.filter((t) => Math.abs(candidate / t.analysis!.bpm - 1) <= 0.08);
    const dist = Math.abs(candidate - center);
    if (group.length > bestCount || (group.length === bestCount && dist < bestDist)) {
      bestCount = group.length;
      bestDist = dist;
      bestGroup = group;
      bestBpm = candidate;
    }
  }
  if (bestCount >= 2) {
    const lower = Math.max(...bestGroup.map((t) => t.analysis!.bpm * 0.92));
    const upper = Math.min(...bestGroup.map((t) => t.analysis!.bpm * 1.08));
    if (lower <= upper) return clamp(center, lower, upper);
  }
  return clamp(bestBpm, 60, 200);
}

function rateFor(track: Track, targetBpm: number): number {
  return clamp(targetBpm / track.analysis!.bpm, 0.92, 1.08);
}

function loopEndFor(track: Track, inAt: number): number {
  const period = 60 / track.analysis!.bpm;
  const available = Math.max(0, track.analysis!.duration - inAt);
  const bars = Math.floor(available / (4 * period));
  const loopBars = bars >= 4 ? Math.min(32, Math.floor(bars / 4) * 4) : Math.max(1, bars);
  return Math.min(track.analysis!.duration, inAt + Math.max(1, loopBars * 4) * period);
}

/** Assigns one foundation (bass owner), one hook and optional high layers. */
function assignRoles(deck: Track[], variation: number): Array<{ track: Track; role: MashupRole }> {
  const pool = [...deck];
  const take = (score: (t: Track) => number): Track => {
    let best = pool[0];
    let bestScore = -Infinity;
    for (const t of pool) {
      const s = score(t) + 0.001 * Math.sin(stableIndex(t.id, variation, 360));
      if (s > bestScore) { bestScore = s; best = t; }
    }
    pool.splice(pool.indexOf(best), 1);
    return best;
  };
  const foundation = take((t) => t.analysis!.bands.low * 0.65 + t.analysis!.energy * 0.35);
  const hook = take((t) => t.analysis!.brightness * 0.55 + t.analysis!.bands.high * 0.35 + t.analysis!.energy * 0.2);
  const roles: Array<{ track: Track; role: MashupRole }> = [
    { track: foundation, role: 'foundation' },
    { track: hook, role: 'hook' },
  ];
  if (pool.length) roles.push({ track: take((t) => t.analysis!.bands.high * 0.7 + t.analysis!.brightness * 0.3), role: 'texture' });
  if (pool.length) roles.push({ track: pool[0], role: 'accent' });
  return roles;
}

export function buildMashupPlan(
  tracks: Track[],
  selectedIds: string[],
  settings: MashupSettings,
  variation = 0,
): MashupPlan {
  const ready = tracks.filter((t) => t.analysis && t.buffer && selectedIds.includes(t.id));
  const empty: MashupPlan = {
    layers: [], events: [], sections: [], totalDuration: 0, targetBpm: 120,
    sampleBeats: settings.sampleBeats, style: settings.style, energyCurve: [],
    maxSimultaneous: 0, harmonyNotes: [], excludedTrackIds: [],
    selectedTrackIds: ready.map((t) => t.id), blockCount: 0, variation,
  };
  if (ready.length < 2) return empty;

  const normVariation = Math.max(0, Math.floor(variation));
  const scored = ready
    .map((track) => ({ track, score: castScore(track, settings.style, ready) }))
    .sort((a, b) => b.score - a.score || a.track.name.localeCompare(b.track.name));
  const cast = scored.slice(0, MAX_CAST).map((item) => item.track);
  const excludedTrackIds = scored.slice(MAX_CAST).map((item) => item.track.id);
  const targetBpm = chooseTargetBpm(cast);
  const beat = 60 / targetBpm;
  const bar = 4 * beat;
  const roundBars = (seconds: number) => Math.max(1, Math.round(seconds / bar)) * bar;
  const phraseDur = roundBars(settings.sampleBeats * beat);
  const peak = settings.style === 'peak';
  const slots = Math.min(MAX_SIMULTANEOUS, cast.length);
  const step = slots >= 4 ? 2 : 1;
  const extraBlocks = cast.length <= slots ? 0 : Math.min(4, Math.ceil((cast.length - slots) / step));
  const blockCount = extraBlocks + 1;

  // -------------------------------------------------------------------------
  // Bar-locked tension & release arc built from `sampleBeats` phrase blocks.
  // Every selected track gets a turn in a rotating 4-deck cast, with one bass
  // owner and synchronized climax phrases at each block's downbeat.
  // -------------------------------------------------------------------------
  const introEnd = roundBars((peak ? 0.25 : 0.5) * phraseDur);
  const drop1 = introEnd + roundBars((peak ? 0.25 : 0.5) * phraseDur);
  const blocks: Array<{ startAt: number; endAt: number; offset: number }> = [];
  let cursor = drop1;
  for (let i = 0; i < blockCount; i++) {
    blocks.push({ startAt: cursor, endAt: cursor + phraseDur, offset: (i * step + normVariation) % cast.length });
    cursor += phraseDur;
  }
  const breakdownEnd = cursor + roundBars(0.5 * phraseDur);
  const finalEnd = breakdownEnd + phraseDur;
  const outroDur = Math.min(bar * 4, roundBars(0.25 * phraseDur));
  const total = finalEnd + outroDur;

  const deckFor = (offset: number) => Array.from(
    { length: slots },
    (_, i) => cast[(offset + i) % cast.length],
  );

  const sections: MashupSection[] = [
    { label: 'Intro', startAt: 0, endAt: introEnd, intensity: 0.32 },
    { label: 'Build', startAt: introEnd, endAt: drop1, intensity: 0.58 },
  ];
  blocks.forEach((block, i) => {
    sections.push({
      label: i === 0 ? 'Drop 1 · synchronized climaxes' : `Phrase block ${i + 1} · key & mood blend`,
      startAt: block.startAt,
      endAt: block.endAt,
      intensity: i === 0 ? 0.92 : 0.85 + 0.04 * (i % 3),
    });
  });
  sections.push(
    { label: 'Breakdown · strip to hook', startAt: cursor, endAt: breakdownEnd, intensity: 0.42 },
    { label: 'Final drop · role reversal', startAt: breakdownEnd, endAt: finalEnd, intensity: 1 },
    { label: 'Outro · filter close', startAt: finalEnd, endAt: total, intensity: 0.25 },
  );

  const layers: MashupLayer[] = [];
  let layerIndex = 0;
  const addLayer = (
    track: Track,
    role: MashupRole,
    startAt: number,
    endAt: number,
    inAt: number,
    band: MashupBand,
    eqChanges: MashupEqChange[] = [],
    gainScale = 1,
  ) => {
    if (endAt - startAt < 0.05) return;
    const a = track.analysis!;
    const rate = rateFor(track, targetBpm);
    const safeIn = clamp(inAt, a.beatMap.phase, Math.max(a.beatMap.phase, a.duration - 0.25));
    const sourceNeeded = Math.max(0, (endAt - startAt) * rate);
    const sourceAvailable = Math.max(0, a.duration - safeIn);
    const looped = sourceNeeded > sourceAvailable + 0.02;
    const loopEnd = looped ? loopEndFor(track, safeIn) : undefined;
    const measureEnd = safeIn + Math.min(sourceNeeded, sourceAvailable || 0.25);
    const baseGain = loudnessGain(track.buffer, safeIn, measureEnd);
    // A carved layer has less broadband energy than its source phrase; keep
    // the role balance musical without over-boosting sub-only material.
    const roleTrim = band === 'bass' ? 1.05 : band === 'mid' ? 0.95 : band === 'high' ? 0.78 : 1;
    const fade = Math.min(beat, (endAt - startAt) * 0.2);
    layers.push({
      id: `${track.id}-${role}-${layerIndex++}`,
      trackId: track.id,
      role,
      startAt: Math.round(startAt * 1000) / 1000,
      endAt: Math.round(endAt * 1000) / 1000,
      inAt: Math.round(safeIn * 1000) / 1000,
      rate: Math.round(rate * 1000000) / 1000000,
      gain: Math.round(baseGain * gainScale * roleTrim * 1000) / 1000,
      band,
      eqChanges: eqChanges.map((change) => ({
        at: Math.round(change.at * 1000) / 1000,
        band: change.band,
      })),
      fadeIn: Math.round(fade * 1000) / 1000,
      fadeOut: Math.round(fade * 1000) / 1000,
      looped,
      loopEnd: loopEnd !== undefined ? Math.round(loopEnd * 1000) / 1000 : undefined,
    });
  };

  const scheduleSection = (
    startAt: number,
    endAt: number,
    deck: Track[],
    kind: 'intro' | 'build' | 'block' | 'breakdown' | 'final' | 'outro',
    blockIndex: number,
  ) => {
    const roles = assignRoles(deck, normVariation + blockIndex);
    const primary = roles[0]; // foundation
    const secondary = roles[1]; // hook
    const harmonicPair = areKeysCompatible(primary.track.analysis!.key, secondary.track.analysis!.key);
    const swapBass = kind === 'final' && harmonicPair
      && (settings.style === 'peak' || settings.style === 'harmonic' || normVariation % 2 === 1);

    const enter = (entry: { track: Track; role: MashupRole }, from: number, to: number, band: MashupBand,
      eqChanges: MashupEqChange[] = [], gainScale = 1, phraseRole?: MashupRole) => {
      if (to - from < 0.05) return;
      const phrase = pickPhrase(entry.track, settings.sampleBeats, phraseRole ?? entry.role,
        normVariation + blockIndex + Math.round(from / Math.max(1, bar)));
      addLayer(entry.track, entry.role, from, to, phrase.start, band, eqChanges, gainScale);
    };

    const span = endAt - startAt;
    if (kind === 'intro') {
      enter(primary, startAt, endAt, 'body', [{ at: endAt - beat, band: 'bass' }], 0.9);
      if (secondary && span >= bar * 2) {
        enter(secondary, endAt - Math.min(bar * Math.floor(span / bar / 2), span - bar), endAt, 'mid', [], 0.75);
      }
      return;
    }
    if (kind === 'build') {
      enter(primary, startAt, endAt, 'body', [{ at: endAt - beat, band: 'bass' }], 0.92);
      if (secondary) enter(secondary, startAt, endAt, 'mid', [{ at: endAt - beat, band: 'mid' }], 0.85);
      if (roles[2] && span >= bar * 2) {
        const high = endAt - Math.min(bar * 2, span - bar);
        enter(roles[2], high, endAt, 'high', [], 0.72);
      }
      return;
    }
    if (kind === 'breakdown') {
      // Classic strip-back: bass and drums out, vocal/melodic hook carries alone.
      enter(secondary, startAt, endAt, 'mid', [{ at: endAt - beat, band: 'body' }], 1.0);
      if (roles[2]) enter(roles[2], startAt, endAt, 'high', [], 0.55);
      return;
    }
    if (kind === 'outro') {
      enter(primary, startAt, endAt, 'body', [], 0.88);
      if (secondary) enter(secondary, startAt, endAt, 'mid', [{ at: startAt + bar, band: 'body' }], 0.8);
      return;
    }

    // Full-energy phrase blocks and the final drop: one bass owner, complementary
    // mid/high roles, and a harmonic bass handover on the final drop.
    enter(primary, startAt, endAt, swapBass ? 'mid' : 'bass', [], swapBass ? 0.9 : 1);
    if (secondary) enter(secondary, startAt, endAt, swapBass ? 'bass' : 'mid', [], 1.0);
    if (roles[2]) enter(roles[2], startAt, endAt, 'high', [], 0.8);
    if (roles[3]) enter(roles[3], startAt, endAt, 'high', [], 0.65);
  };

  const introDeck = deckFor((normVariation) % cast.length);
  scheduleSection(0, introEnd, introDeck, 'intro', 0);
  scheduleSection(introEnd, drop1, introDeck, 'build', 0);
  blocks.forEach((block, i) => scheduleSection(block.startAt, block.endAt, deckFor(block.offset), 'block', i + 1));
  scheduleSection(cursor, breakdownEnd, deckFor((blockCount * step + normVariation) % cast.length), 'breakdown', blockCount + 1);
  const finalDeck = deckFor(((blockCount + 1) * step + normVariation) % cast.length);
  scheduleSection(breakdownEnd, finalEnd, finalDeck, 'final', blockCount + 2);
  scheduleSection(finalEnd, total, finalDeck, 'outro', blockCount + 3);

  // -------------------------------------------------------------------------
  // Timeline events & human-readable DJ technique notes
  // -------------------------------------------------------------------------
  const events: MixEvent[] = [];
  const activeAt = (time: number) => layers.filter((l) => time >= l.startAt && time < l.endAt);
  const pushEvent = (kind: MixEvent['kind'], at: number, label: string, detail: string, trackIds: string[]) => {
    events.push({ kind, at: Math.round(at * 1000) / 1000, label, detail, trackIds, activeCount: Math.max(1, activeAt(at).length), section: 0 });
  };
  pushEvent('intro', 0, `Intro · ${introDeck[0].name}`, 'Low-passed bed · EQ opens into the build', activeAt(0.05).map((l) => l.trackId));
  pushEvent('layer-in', introEnd, `Hook enters · ${introDeck[1]?.name ?? introDeck[0].name}`, 'High-passed (bass cut) · tension before the drop', activeAt(introEnd + 0.05).map((l) => l.trackId));
  blocks.forEach((block, i) => {
    const names = deckFor(block.offset).map((t) => t.name).join(' + ');
    pushEvent('peak', block.startAt,
      i === 0 ? 'Drop 1 · synchronized climaxes' : `Phrase block ${i + 1} · ${names}`,
      `${settings.sampleBeats}-beat climax phrases aligned on the downbeat · one bass owner`,
      activeAt(block.startAt + 0.05).map((l) => l.trackId));
  });
  pushEvent('breakdown', cursor, 'Breakdown · strip to hook', 'Bass & percussion out · contrast before final drop', activeAt(cursor + 0.05).map((l) => l.trackId));
  pushEvent('bass-swap', breakdownEnd, `Final drop · ${finalDeck[0].name} + ${finalDeck[1]?.name ?? finalDeck[0].name}`, 'Harmonic bass handover · full EQ frequency carving', activeAt(breakdownEnd + 0.05).map((l) => l.trackId));
  pushEvent('outro', finalEnd, 'Outro · filter close', 'Equal-power fade · original keys intact', activeAt(finalEnd + 0.05).map((l) => l.trackId));
  events.sort((a, b) => a.at - b.at);

  const syncError = Math.max(...cast.map((t) => Math.abs(t.analysis!.bpm * rateFor(t, targetBpm) - targetBpm) / targetBpm * 100));
  const camelot = cast.map((t) => `${t.name} ${t.analysis!.key.camelot}`).join(' · ');
  const harmonicCount = cast.filter((t) => areKeysCompatible(cast[0].analysis!.key, t.analysis!.key)).length;
  const harmonyNotes = [
    `Harmonic map: ${camelot}${harmonicCount === cast.length ? ' · Camelot-compatible blend' : ` · ${harmonicCount}/${cast.length} compatible with ${cast[0].name}; EQ carving limits tonal clash`}`,
    `Mood roles: ${introDeck[0].name} (${introDeck[0].analysis!.mood}) opens · ${finalDeck[1]?.name ?? finalDeck[0].name} closes the arc`,
    `Beat-locked ${targetBpm} BPM · ±${syncError.toFixed(1)}% pitch-fader sync · original keys, no time-stretch`,
    `${blockCount} × ${settings.sampleBeats}-beat phrase blocks · one bass owner per block · equal-power downbeat crossfades · EQ frequency carving`,
  ];
  if (excludedTrackIds.length) {
    harmonyNotes.push(`${excludedTrackIds.length} selected track(s) left out to stay within the ${MAX_CAST}-layer browser budget.`);
  }

  // Energy curve for the SetMap (time-domain arrangement arc).
  const buckets = 64;
  const energyCurve: number[] = [];
  for (let b = 0; b < buckets; b++) {
    const t = ((b + 0.5) / buckets) * total;
    let e = 0;
    for (const layer of layers) {
      if (t < layer.startAt || t > layer.endAt) continue;
      const track = cast.find((c) => c.id === layer.trackId);
      if (!track) continue;
      const u = layer.inAt + (t - layer.startAt) * layer.rate;
      const a = track.analysis!;
      const roleWeight = layer.band === 'bass' || layer.band === 'body' ? 0.85
        : layer.band === 'mid' ? 0.75 : layer.band === 'high' ? 0.45 : 1;
      e = Math.max(e, sampleCurve(a.beatMap.energyCurve, u, a.duration, a.energy) * roleWeight);
    }
    energyCurve.push(clamp(e || 0.1, 0.05, 1));
  }

  const probeTimes = [0.05, introEnd, drop1, ...blocks.map((b) => b.startAt + 0.05), cursor, breakdownEnd, finalEnd];
  return {
    layers, events, sections, totalDuration: total, targetBpm,
    sampleBeats: settings.sampleBeats, style: settings.style, energyCurve,
    maxSimultaneous: Math.max(0, ...probeTimes.map((t) => activeAt(t).length)),
    harmonyNotes, excludedTrackIds, selectedTrackIds: ready.map((t) => t.id),
    blockCount, variation: normVariation,
  };
}

/** Offline render of a mashup plan: frequency-carved EQ roles, equal-power
 *  fades, section filter sweeps, loudness-matched layers and clean mastering. */
export async function renderMashup(
  tracks: Track[],
  plan: MashupPlan,
  onProgress?: (p: number) => void,
): Promise<AudioBuffer> {
  const sampleRate = 44100;
  const length = Math.max(1, Math.ceil(plan.totalDuration * sampleRate));
  const offline = new OfflineAudioContext(2, length, sampleRate);
  const beat = 60 / Math.max(60, plan.targetBpm);

  const masterHp = offline.createBiquadFilter();
  masterHp.type = 'highpass';
  masterHp.frequency.value = 26;
  masterHp.Q.value = 0.707;
  const glue = offline.createDynamicsCompressor();
  glue.threshold.value = -12;
  glue.knee.value = 18;
  glue.ratio.value = 2;
  glue.attack.value = 0.015;
  glue.release.value = 0.22;
  const trim = offline.createGain();
  trim.gain.value = 0.9;
  masterHp.connect(glue);
  glue.connect(trim);
  trim.connect(offline.destination);

  const trackMap = new Map(tracks.map((t) => [t.id, t]));
  const loopCache = new Map<string, AudioBuffer | null>();

  for (let i = 0; i < plan.layers.length; i++) {
    const layer = plan.layers[i];
    const buffer = trackMap.get(layer.trackId)?.buffer;
    if (!buffer) continue;

    const source = offline.createBufferSource();
    let playbackBuffer = buffer;
    let playbackOffset = layer.inAt;
    let loopStart = layer.inAt;
    let loopEnd = layer.loopEnd;
    if (layer.looped && layer.loopEnd !== undefined) {
      const key = `${layer.trackId}:${layer.inAt}:${layer.loopEnd}`;
      let loopBuffer = loopCache.get(key);
      if (loopBuffer === undefined) {
        loopBuffer = makeSeamlessLoopBuffer(offline, buffer, layer.inAt, layer.loopEnd);
        loopCache.set(key, loopBuffer);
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
    const highpass = offline.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.Q.value = 0.707;
    const initial = BAND_FILTERS[layer.band];
    lowpass.frequency.value = initial.lp;
    highpass.frequency.value = initial.hp;

    const gain = offline.createGain();
    source.connect(lowpass);
    lowpass.connect(highpass);
    highpass.connect(gain);
    gain.connect(masterHp);

    const start = Math.max(0, layer.startAt);
    const dur = Math.max(0.1, layer.endAt - layer.startAt);
    const fadeIn = Math.min(layer.fadeIn, dur * 0.35);
    const fadeOut = Math.min(layer.fadeOut, dur * 0.35);
    scheduleEqualPower(gain.gain, start, fadeIn, 'in', layer.gain);
    scheduleEqualPower(gain.gain, start + dur - fadeOut, fadeOut, 'out', layer.gain);

    // Beat-aligned EQ role automation (e.g. full -> body -> bass, or bass swap).
    let current = initial;
    const ramp = Math.min(beat * 0.75, 0.45);
    for (const change of layer.eqChanges) {
      const at = clamp(change.at, start + 0.02, start + dur - 0.02);
      const target = BAND_FILTERS[change.band];
      highpass.frequency.setValueAtTime(current.hp, at);
      highpass.frequency.exponentialRampToValueAtTime(target.hp, at + ramp);
      lowpass.frequency.setValueAtTime(current.lp, at);
      lowpass.frequency.exponentialRampToValueAtTime(target.lp, at + ramp);
      current = target;
    }

    source.start(start, playbackOffset);
    source.stop(start + dur);
    onProgress?.(((i + 1) / plan.layers.length) * 0.78);
  }

  const rendered = await offline.startRendering();
  let peak = 0;
  for (let c = 0; c < rendered.numberOfChannels; c++) {
    const data = rendered.getChannelData(c);
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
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
  onProgress?.(0.82);
  return rendered;
}

export async function renderMashupMp3(
  tracks: Track[],
  plan: MashupPlan,
  onProgress?: (p: number) => void,
): Promise<Blob> {
  const buffer = await renderMashup(tracks, plan, (p) => onProgress?.(p * 0.7));
  return audioBufferToMp3(buffer, 256, (p) => onProgress?.(0.7 + p * 0.3));
}

export const MASHUP_STYLES: Array<{ id: MashupStyle; name: string; desc: string }> = [
  { id: 'harmonic', name: 'Harmonic', desc: 'Camelot-compatible keys first' },
  { id: 'energy', name: 'Energy arc', desc: 'Mood & climax-driven' },
  { id: 'vocal-forward', name: 'Vocal-forward', desc: 'Bright hooks on top' },
  { id: 'peak', name: 'Peak time', desc: 'Fast drop, max drive' },
];

export const MASHUP_SAMPLE_BEATS: MashupSampleBeats[] = [16, 32, 64, 128];
