import type { MixEvent, Track, TrackSection } from '../types';
import { audioBufferToMp3, clamp, loudnessGain, makeSeamlessLoopBuffer, scheduleEqualPower } from './audio';
import { areKeysCompatible, camelotFor } from './key';

export type MashupSampleBeats = 16 | 32 | 64 | 128;
export type MashupStyle = 'harmonic' | 'energy' | 'vocal-forward' | 'peak';
export type MashupSettings = {
  sampleBeats: MashupSampleBeats;
  style: MashupStyle;
};

export type MashupEditorMode = 'suggested' | 'manual';
export type MashupManualSlot = {
  hostSection: string;
  guestSection: string;
  other: boolean;
  drums: boolean;
  bass: boolean;
  vocals: boolean;
};

export type MashupManualSettings = {
  hostTrackId: string;
  guestTrackId: string;
  sampleBeats: MashupSampleBeats;
  slots: MashupManualSlot[];
};

export function makeDefaultManualSlots(count = 6): MashupManualSlot[] {
  return Array.from({ length: count }, (_, index) => ({
    hostSection: index === 0 ? 'intro' : index === count - 1 ? 'outro' : index % 3 === 0 ? 'verse' : 'chorus',
    guestSection: index < 1 ? 'verse' : index === count - 2 ? 'bridge' : 'chorus',
    other: true,
    drums: index > 0,
    bass: index > 1,
    vocals: index > 0,
  }));
}

export type MashupBand = 'full' | 'body' | 'bass' | 'mid' | 'high';
export type MashupRole = 'foundation' | 'hook' | 'texture' | 'accent';
export type MashupStem = 'full' | 'vocals' | 'drums' | 'bass' | 'other';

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
  stem?: MashupStem;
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
  mode: 'full-mix' | 'stem-aware' | 'manual';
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

function keyAfterPitchFader(track: Track, targetBpm: number) {
  const key = track.analysis!.key;
  const semitones = Math.round(12 * Math.log2(rateFor(track, targetBpm)));
  const root = ((key.root + semitones) % 12 + 12) % 12;
  return { ...key, root, camelot: camelotFor(root, key.mode) };
}

function harmonicFitAfterPitchFader(left: Track, right: Track, targetBpm: number): boolean {
  return areKeysCompatible(keyAfterPitchFader(left, targetBpm), keyAfterPitchFader(right, targetBpm));
}

export type MashupPairCompatibility = {
  targetBpm: number;
  tempoDeltaPercent: number;
  harmonic: boolean;
  hostEffectiveCamelot: string;
  guestEffectiveCamelot: string;
};

/** Lightweight, local compatibility advice for the manual editor. */
export function inspectMashupPair(host: Track, guest: Track): MashupPairCompatibility {
  const targetBpm = chooseTargetBpm([host, guest]);
  return {
    targetBpm,
    tempoDeltaPercent: Math.abs(host.analysis!.bpm / guest.analysis!.bpm - 1) * 100,
    harmonic: harmonicFitAfterPitchFader(host, guest, targetBpm),
    hostEffectiveCamelot: keyAfterPitchFader(host, targetBpm).camelot,
    guestEffectiveCamelot: keyAfterPitchFader(guest, targetBpm).camelot,
  };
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

function buildFullMashupPlan(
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
    mode: 'full-mix',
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
    mode: 'full-mix',
  };
}

function pickSectionPhrase(
  track: Track,
  beats: number,
  labels: string[],
  role: MashupRole,
  variation: number,
  anchor?: { track: Track; start: number; targetBpm?: number },
): PhraseChoice {
  const a = track.analysis!;
  const period = 60 / a.bpm;
  const bar = 4 * period;
  const phrase = beats * period;
  const wanted = new Set(labels.map((label) => label.toLowerCase()));
  const sections = (track.sections ?? []).filter((section) => wanted.has(section.label.toLowerCase()));
  const windows: TrackSection[] = sections.length
    ? sections
    : (track.sections ?? []).length ? track.sections! : [{ start: a.beatMap.phase, end: a.duration, label: 'full' }];
  const candidates: PhraseChoice[] = [];

  for (const section of windows) {
    const first = Math.max(a.beatMap.phase, section.start);
    const aligned = a.beatMap.phase + Math.max(0, Math.ceil((first - a.beatMap.phase) / bar)) * bar;
    const last = Math.min(a.duration - bar * 0.15, section.end);
    for (let start = aligned; start <= last + 0.01; start += bar) {
      const stats = phraseStats(track, start, phrase);
      let score = stats.energy * 1.15;
      if (role === 'foundation') score += stats.low * 0.7;
      else if (role === 'hook') score += stats.high * 0.75 + a.brightness * 0.25;
      else score += stats.high * 0.55;
      if (wanted.has(section.label.toLowerCase())) score += 0.9;
      if (section.label.toLowerCase() === 'chorus') score += role === 'hook' ? 0.45 : 0.2;
      if (section.label.toLowerCase() === 'intro' || section.label.toLowerCase() === 'outro') score -= 0.25;
      if (anchor) score += phraseHarmonyScore(anchor.track, anchor.start, track, start, phrase, anchor.targetBpm) * 0.9;
      score += 0.01 * Math.sin((start / Math.max(1, bar)) * (variation + 1.7));
      candidates.push({
        start,
        climaxAt: stats.climaxAt,
        score,
        energy: stats.energy,
        low: stats.low,
        high: stats.high,
      });
    }
  }
  if (!candidates.length) return pickPhrase(track, beats, role, variation);
  candidates.sort((left, right) => right.score - left.score);
  const top = candidates[0].score;
  const nearBest = candidates.filter((candidate) => candidate.score >= top - 0.12);
  return nearBest[variation % nearBest.length];
}

function phraseChroma(track: Track, start: number, duration: number): number[] {
  const curve = track.analysis?.chromaCurve;
  const key = track.analysis?.key;
  if (!curve?.length || !track.analysis || track.analysis.duration <= 0) {
    const fallback = Array(12).fill(0);
    if (key) fallback[key.root] = 1;
    return fallback;
  }
  const from = clamp(Math.floor((start / track.analysis.duration) * curve.length), 0, curve.length - 1);
  const to = clamp(
    Math.max(from + 1, Math.ceil(((start + duration) / track.analysis.duration) * curve.length)),
    from + 1,
    curve.length,
  );
  const result = Array(12).fill(0);
  for (let i = from; i < to; i++) {
    const row = curve[i] ?? [];
    for (let pc = 0; pc < 12; pc++) result[pc] += row[pc] ?? 0;
  }
  const total = result.reduce((sum, value) => sum + value, 0);
  return total > 1e-8 ? result.map((value) => value / total) : result;
}

/** Approximate phrase-level harmonic compatibility from the stored chroma envelope. */
function phraseHarmonyScore(
  leftTrack: Track,
  leftStart: number,
  rightTrack: Track,
  rightStart: number,
  duration: number,
  targetBpm?: number,
): number {
  const left = phraseChroma(leftTrack, leftStart, duration);
  const right = phraseChroma(rightTrack, rightStart, duration);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < 12; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  const cosine = dot / Math.sqrt(leftNorm * rightNorm + 1e-8);
  const keyCompatible = targetBpm
    ? harmonicFitAfterPitchFader(leftTrack, rightTrack, targetBpm)
    : areKeysCompatible(leftTrack.analysis!.key, rightTrack.analysis!.key);
  const keyBonus = keyCompatible ? 0.18 : -0.18;
  return clamp(cosine + keyBonus, 0, 1);
}

/**
 * Selects a directional pair for a stem mashup. This is deliberately not a
 * symmetric similarity search: the host needs a stable low-end foundation and
 * the guest needs a clean, bright vocal/melodic role.
 */
export function chooseMashupStemPair(
  tracks: Track[],
  settings: MashupSettings,
  variation = 0,
): { host: Track; guest: Track } | null {
  const ready = tracks.filter((track) => track.analysis && track.buffer);
  const candidates: Array<{ host: Track; guest: Track; score: number }> = [];
  for (const host of ready) {
    for (const guest of ready) {
      if (host.id === guest.id) continue;
      const hostAnalysis = host.analysis!;
      const guestAnalysis = guest.analysis!;
      const tempoDistance = Math.abs(hostAnalysis.bpm / guestAnalysis.bpm - 1);
      const roughTargetBpm = (hostAnalysis.bpm + guestAnalysis.bpm) * 0.5;
      const harmonic = harmonicFitAfterPitchFader(host, guest, roughTargetBpm) ? 2.2 : -2.2;
      const tempo = tempoDistance <= 0.08 ? 1.2 - tempoDistance * 4 : -tempoDistance * 5;
      const hostRole = hostAnalysis.bands.low * 1.35 + hostAnalysis.energy * 0.45;
      const guestRole = guestAnalysis.brightness * 0.75 + guestAnalysis.bands.high * 0.75 + guestAnalysis.energy * 0.3;
      const sectionBonus = (guest.sections ?? []).some((section) => section.label.toLowerCase() === 'chorus') ? 0.35 : 0;
      const styleBonus = settings.style === 'vocal-forward' ? guestRole * 0.35 : settings.style === 'peak'
        ? hostAnalysis.energy * 0.35 : 0;
      candidates.push({ host, guest, score: hostRole + guestRole + harmonic + tempo + sectionBonus + styleBonus });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((left, right) => right.score - left.score
    || left.host.name.localeCompare(right.host.name)
    || left.guest.name.localeCompare(right.guest.name));
  const nearBest = candidates.slice(0, Math.min(3, candidates.length));
  const selected = nearBest[Math.min(Math.max(0, Math.floor(variation)), nearBest.length - 1)];
  return { host: selected.host, guest: selected.guest };
}

function buildStemAwareMashupPlan(
  tracks: Track[],
  selectedIds: string[],
  settings: MashupSettings,
  variation: number,
): MashupPlan {
  const ready = tracks.filter((track) => track.analysis && track.buffer);
  const pair = chooseMashupStemPair(ready.filter((track) => track.stems), settings, variation);
  if (!pair) return buildFullMashupPlan(tracks, selectedIds, settings, variation);

  const host = pair.host;
  const guest = pair.guest;
  const normVariation = Math.max(0, Math.floor(variation));
  const targetBpm = chooseTargetBpm([host, guest]);
  const beat = 60 / targetBpm;
  const bar = 4 * beat;
  const roundBars = (seconds: number) => Math.max(1, Math.round(seconds / bar)) * bar;
  const phraseDur = roundBars(settings.sampleBeats * beat);
  const blockCount = 4 + (normVariation % 2);
  const introEnd = roundBars(phraseDur * 0.5);
  const buildEnd = introEnd + roundBars(phraseDur * 0.5);
  const blocks = Array.from({ length: blockCount }, (_, index) => ({
    startAt: buildEnd + index * phraseDur,
    endAt: buildEnd + (index + 1) * phraseDur,
  }));
  const breakdownStart = buildEnd + blockCount * phraseDur;
  const breakdownEnd = breakdownStart + roundBars(phraseDur * 0.5);
  const finalEnd = breakdownEnd + phraseDur;
  const outroEnd = finalEnd + Math.min(bar * 4, roundBars(phraseDur * 0.25));
  const total = outroEnd;

  const sections: MashupSection[] = [
    { label: 'Intro · host instrumental', startAt: 0, endAt: introEnd, intensity: 0.28 },
    { label: 'Build · guest vocal tease', startAt: introEnd, endAt: buildEnd, intensity: 0.58 },
    ...blocks.map((block, index) => ({
      label: index === blockCount - 1 ? 'Final drop · full stem payoff' : `Drop ${index + 1} · chorus phrase`,
      startAt: block.startAt,
      endAt: block.endAt,
      intensity: index === blockCount - 1 ? 1 : 0.86 + (index % 2) * 0.05,
    })),
    { label: 'Breakdown · vocal spotlight', startAt: breakdownStart, endAt: breakdownEnd, intensity: 0.4 },
    { label: 'Final drop · role locked', startAt: breakdownEnd, endAt: finalEnd, intensity: 1 },
    { label: 'Outro · instrumental release', startAt: finalEnd, endAt: total, intensity: 0.24 },
  ];

  const layers: MashupLayer[] = [];
  let layerIndex = 0;
  const addLayer = (
    track: Track,
    role: MashupRole,
    stem: MashupStem,
    startAt: number,
    endAt: number,
    inAt: number,
    band: MashupBand,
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
    const baseGain = stem === 'full' ? loudnessGain(track.buffer!, safeIn, Math.min(a.duration, safeIn + sourceNeeded)) : 1;
    const stemTrim = stem === 'bass' ? 0.92 : stem === 'drums' ? 0.82 : stem === 'vocals' ? 0.94 : 0.86;
    const fade = Math.min(beat * 0.75, (endAt - startAt) * 0.22);
    layers.push({
      id: `${track.id}-${stem}-${role}-${layerIndex++}`,
      trackId: track.id,
      role,
      startAt: Math.round(startAt * 1000) / 1000,
      endAt: Math.round(endAt * 1000) / 1000,
      inAt: Math.round(safeIn * 1000) / 1000,
      rate: Math.round(rate * 1000000) / 1000000,
      gain: Math.round(baseGain * stemTrim * gainScale * 1000) / 1000,
      band,
      stem,
      eqChanges: [],
      fadeIn: Math.round(fade * 1000) / 1000,
      fadeOut: Math.round(fade * 1000) / 1000,
      looped,
      loopEnd: loopEnd === undefined ? undefined : Math.round(loopEnd * 1000) / 1000,
    });
  };
  const phrase = (
    track: Track,
    labels: string[],
    role: MashupRole,
    salt: number,
  ) => pickSectionPhrase(track, settings.sampleBeats, labels, role, normVariation + salt).start;
  const addHostStem = (
    stem: MashupStem,
    startAt: number,
    endAt: number,
    inAt: number,
    band: MashupBand,
    gain: number,
  ) => addLayer(host, 'foundation', stem, startAt, endAt, inAt, band, gain);
  const addGuestVocal = (
    startAt: number,
    endAt: number,
    inAt: number,
    gain: number,
  ) => addLayer(guest, 'hook', 'vocals', startAt, endAt, inAt, 'full', gain);

  const introHost = phrase(host, ['intro', 'instrumental', 'verse'], 'foundation', 0);
  const buildHost = phrase(host, ['verse', 'instrumental'], 'foundation', 1);
  const buildGuest = pickSectionPhrase(guest, settings.sampleBeats, ['verse', 'bridge'], 'hook', normVariation + 3, { track: host, start: buildHost, targetBpm });
  addHostStem('other', 0, introEnd, introHost, 'body', 0.86);
  addHostStem('other', introEnd, buildEnd, buildHost, 'body', 0.9);
  addHostStem('drums', introEnd + roundBars(phraseDur * 0.25), buildEnd, buildHost, 'body', 0.72);
  addGuestVocal(buildEnd - roundBars(phraseDur * 0.25), buildEnd, buildGuest.start, 0.66);

  blocks.forEach((block, index) => {
    const labels = index === blockCount - 1 || index % 2 === 0
      ? ['chorus', 'verse', 'instrumental']
      : ['verse', 'bridge', 'chorus'];
    const salt = index * 4 + 4;
    const hostPhrase = phrase(host, labels, 'foundation', salt);
    const guestLabels = index === blockCount - 1 ? ['chorus', 'verse'] : labels;
    const guestPhrase = pickSectionPhrase(
      guest,
      settings.sampleBeats,
      guestLabels,
      'hook',
      normVariation + salt + 3,
      { track: host, start: hostPhrase, targetBpm },
    );
    addHostStem('other', block.startAt, block.endAt, hostPhrase, 'body', 0.88);
    addHostStem('drums', block.startAt, block.endAt, hostPhrase, 'body', 0.76);
    addHostStem('bass', block.startAt, block.endAt, hostPhrase, 'bass', 0.86);
    addGuestVocal(block.startAt, block.endAt, guestPhrase.start, 0.92);
  });

  const breakdownHost = phrase(host, ['bridge', 'verse', 'instrumental'], 'foundation', 40);
  const breakdownGuest = pickSectionPhrase(guest, settings.sampleBeats, ['bridge', 'verse'], 'hook', normVariation + 41, { track: host, start: breakdownHost, targetBpm });
  const finalHost = phrase(host, ['chorus', 'instrumental', 'verse'], 'foundation', 42);
  const finalGuest = pickSectionPhrase(guest, settings.sampleBeats, ['chorus', 'verse'], 'hook', normVariation + 45, { track: host, start: finalHost, targetBpm });
  const outroHost = phrase(host, ['outro', 'instrumental', 'verse'], 'foundation', 46);
  addHostStem('other', breakdownStart, breakdownEnd, breakdownHost, 'body', 0.72);
  addGuestVocal(breakdownStart, breakdownEnd, breakdownGuest.start, 0.88);
  addHostStem('other', breakdownEnd, finalEnd, finalHost, 'body', 0.9);
  addHostStem('drums', breakdownEnd, finalEnd, finalHost, 'body', 0.78);
  addHostStem('bass', breakdownEnd, finalEnd, finalHost, 'bass', 0.9);
  addGuestVocal(breakdownEnd, finalEnd, finalGuest.start, 0.96);
  addHostStem('other', finalEnd, total, outroHost, 'body', 0.76);
  addHostStem('drums', finalEnd, total, outroHost, 'body', 0.56);

  const activeAt = (time: number) => layers.filter((layer) => time >= layer.startAt && time < layer.endAt);
  const events: MixEvent[] = [];
  const pushEvent = (kind: MixEvent['kind'], at: number, label: string, detail: string) => {
    events.push({
      kind,
      at: Math.round(at * 1000) / 1000,
      label,
      detail,
      trackIds: [...new Set(activeAt(at + 0.05).map((layer) => layer.trackId))],
      activeCount: Math.max(1, activeAt(at + 0.05).length),
      section: 0,
    });
  };
  pushEvent('intro', 0, `Intro · ${host.name}`, 'Host instrumental other stem · low-end held back');
  pushEvent('layer-in', introEnd, `Build · ${guest.name} vocal tease`, 'Verse/bridge vocal enters only after the host is established');
  blocks.forEach((block, index) => pushEvent(
    'peak',
    block.startAt,
    index === blockCount - 1 ? 'Final drop · chorus payoff' : `Drop ${index + 1} · chorus-aligned`,
    'One host instrumental + one guest vocal · separate bass, drums and other stems',
  ));
  pushEvent('breakdown', breakdownStart, 'Breakdown · vocal spotlight', 'Bass and drums leave space for the guest vocal');
  pushEvent('bass-swap', breakdownEnd, 'Final drop · full stem payoff', 'Host bass returns under the selected chorus phrase');
  pushEvent('outro', finalEnd, 'Outro · instrumental release', 'Guest vocal exits before the host fades');
  events.sort((left, right) => left.at - right.at);

  const syncError = Math.max(...[host, guest].map((track) =>
    Math.abs(track.analysis!.bpm * rateFor(track, targetBpm) - targetBpm) / targetBpm * 100));
  const harmonyNotes = [
    `AI stem arrangement: ${guest.name} vocals over ${host.name} instrumental · LinkSeg section labels guide verse/chorus choices.`,
    `Harmonic map: ${host.name} ${host.analysis!.key.camelot} → ${keyAfterPitchFader(host, targetBpm).camelot} + ${guest.name} ${guest.analysis!.key.camelot} → ${keyAfterPitchFader(guest, targetBpm).camelot}${harmonicFitAfterPitchFader(host, guest, targetBpm) ? ' · compatible after pitch-fader sync' : ' · caution: pitch-fader shifts create a harmonic clash'}.`,
    `Beat-locked ${targetBpm} BPM · ±${syncError.toFixed(1)}% pitch-fader sync · no time-stretch; effective keys are checked after tempo sync.`,
    `${blockCount} × ${settings.sampleBeats}-beat chorus/verse phrases · one host bass owner · separate vocal/drums/bass/other stems.`,
  ];
  const excludedTrackIds = ready
    .filter((track) => track.id !== host.id && track.id !== guest.id)
    .map((track) => track.id);

  const energyCurve: number[] = [];
  for (let bucket = 0; bucket < 64; bucket++) {
    const time = ((bucket + 0.5) / 64) * total;
    let energy = 0;
    for (const layer of layers) {
      if (time < layer.startAt || time > layer.endAt) continue;
      const source = layer.trackId === host.id ? host : guest;
      const sourceTime = layer.inAt + (time - layer.startAt) * layer.rate;
      const weight = layer.stem === 'bass' || layer.stem === 'drums' ? 0.8
        : layer.stem === 'vocals' ? 0.78 : 0.7;
      energy = Math.max(energy, sampleCurve(source.analysis!.beatMap.energyCurve, sourceTime, source.analysis!.duration, source.analysis!.energy) * weight);
    }
    energyCurve.push(clamp(energy || 0.1, 0.05, 1));
  }
  const probes = [0.05, introEnd, buildEnd, ...blocks.map((block) => block.startAt + 0.05), breakdownStart, breakdownEnd, finalEnd];
  return {
    layers,
    events,
    sections,
    totalDuration: total,
    targetBpm,
    sampleBeats: settings.sampleBeats,
    style: settings.style,
    energyCurve,
    maxSimultaneous: Math.max(0, ...probes.map((time) => activeAt(time).length)),
    harmonyNotes,
    excludedTrackIds,
    selectedTrackIds: selectedIds,
    blockCount,
    variation: normVariation,
    mode: 'stem-aware',
  };
}

export function buildManualMashupPlan(
  tracks: Track[],
  selectedIds: string[],
  settings: MashupManualSettings,
): MashupPlan {
  const ready = tracks.filter((track) => track.analysis && track.buffer);
  const host = ready.find((track) => track.id === settings.hostTrackId);
  const guest = ready.find((track) => track.id === settings.guestTrackId);
  if (!host?.stems || !guest?.stems || host.id === guest.id) {
    return buildFullMashupPlan(tracks, selectedIds, {
      sampleBeats: settings.sampleBeats,
      style: 'harmonic',
    }, 0);
  }

  const targetBpm = chooseTargetBpm([host, guest]);
  const beat = 60 / targetBpm;
  const bar = 4 * beat;
  const roundBars = (seconds: number) => Math.max(1, Math.round(seconds / bar)) * bar;
  const phraseDur = roundBars(settings.sampleBeats * beat);
  const slots = settings.slots.length ? settings.slots : makeDefaultManualSlots();
  const total = slots.length * phraseDur;
  const sections: MashupSection[] = slots.map((slot, index) => ({
    label: `Slot ${index + 1} · ${slot.hostSection} + ${slot.guestSection}`,
    startAt: index * phraseDur,
    endAt: (index + 1) * phraseDur,
    intensity: slot.bass && slot.drums ? 0.95 : slot.vocals ? 0.68 : 0.42,
  }));
  const layers: MashupLayer[] = [];
  let layerIndex = 0;
  const addLayer = (
    track: Track,
    role: MashupRole,
    stem: MashupStem,
    startAt: number,
    endAt: number,
    inAt: number,
    band: MashupBand,
    gainScale: number,
  ) => {
    const a = track.analysis!;
    const rate = rateFor(track, targetBpm);
    const safeIn = clamp(inAt, a.beatMap.phase, Math.max(a.beatMap.phase, a.duration - 0.25));
    const sourceNeeded = Math.max(0, (endAt - startAt) * rate);
    const sourceAvailable = Math.max(0, a.duration - safeIn);
    const looped = sourceNeeded > sourceAvailable + 0.02;
    const loopEnd = looped ? loopEndFor(track, safeIn) : undefined;
    const trim = stem === 'vocals' ? 0.94 : stem === 'bass' ? 0.92 : stem === 'drums' ? 0.82 : 0.86;
    const fade = Math.min(beat * 0.65, (endAt - startAt) * 0.2);
    layers.push({
      id: `manual-${track.id}-${stem}-${layerIndex++}`,
      trackId: track.id,
      role,
      startAt: Math.round(startAt * 1000) / 1000,
      endAt: Math.round(endAt * 1000) / 1000,
      inAt: Math.round(safeIn * 1000) / 1000,
      rate: Math.round(rate * 1000000) / 1000000,
      gain: Math.round(trim * gainScale * 1000) / 1000,
      band,
      stem,
      eqChanges: [],
      fadeIn: Math.round(fade * 1000) / 1000,
      fadeOut: Math.round(fade * 1000) / 1000,
      looped,
      loopEnd: loopEnd === undefined ? undefined : Math.round(loopEnd * 1000) / 1000,
    });
  };

  slots.forEach((slot, index) => {
    const startAt = index * phraseDur;
    const endAt = startAt + phraseDur;
    const hostPhrase = pickSectionPhrase(host, settings.sampleBeats, [slot.hostSection], 'foundation', index);
    const guestPhrase = pickSectionPhrase(
      guest,
      settings.sampleBeats,
      [slot.guestSection],
      'hook',
      index + 11,
      { track: host, start: hostPhrase.start, targetBpm },
    );
    if (slot.other) addLayer(host, 'foundation', 'other', startAt, endAt, hostPhrase.start, 'body', 0.88);
    if (slot.drums) addLayer(host, 'foundation', 'drums', startAt, endAt, hostPhrase.start, 'body', 0.76);
    if (slot.bass) addLayer(host, 'foundation', 'bass', startAt, endAt, hostPhrase.start, 'bass', 0.86);
    if (slot.vocals) addLayer(guest, 'hook', 'vocals', startAt, endAt, guestPhrase.start, 'full', 0.92);
  });

  const activeAt = (time: number) => layers.filter((layer) => time >= layer.startAt && time < layer.endAt);
  const events: MixEvent[] = sections.map((section, index) => ({
    kind: index === 0 ? 'intro' : 'peak',
    at: section.startAt,
    label: section.label,
    detail: 'Manual stem slot · same host source phrase feeds every selected host stem',
    trackIds: [...new Set(activeAt(section.startAt + 0.05).map((layer) => layer.trackId))],
    activeCount: Math.max(1, activeAt(section.startAt + 0.05).length),
    section: index,
  }));
  const syncError = Math.max(...[host, guest].map((track) =>
    Math.abs(track.analysis!.bpm * rateFor(track, targetBpm) - targetBpm) / targetBpm * 100));
  const harmonicCompatible = harmonicFitAfterPitchFader(host, guest, targetBpm);
  const harmonyNotes = [
    `Manual stem arrangement: ${host.name} host + ${guest.name} guest vocal · LinkSeg labels are used only as navigable section names.`,
    `Every selected host stem in a slot uses the same source phrase, keeping drums, bass and instruments phase-coherent.`,
    `Effective Camelot: ${host.analysis!.key.camelot} → ${keyAfterPitchFader(host, targetBpm).camelot} + ${guest.analysis!.key.camelot} → ${keyAfterPitchFader(guest, targetBpm).camelot}${harmonicCompatible ? ' · compatible' : ' · caution: harmonic clash possible'}.`,
    `Beat-locked ${targetBpm} BPM · ±${syncError.toFixed(1)}% pitch-fader sync · effective keys checked after tempo sync.`,
    `${slots.length} editable ${settings.sampleBeats}-beat slots · use the timeline controls to mute or restore each stem lane.`,
  ];
  const energyCurve: number[] = [];
  for (let bucket = 0; bucket < 64; bucket++) {
    const time = ((bucket + 0.5) / 64) * total;
    let energy = 0;
    for (const layer of layers) {
      if (time < layer.startAt || time > layer.endAt) continue;
      const source = layer.trackId === host.id ? host : guest;
      const sourceTime = layer.inAt + (time - layer.startAt) * layer.rate;
      const weight = layer.stem === 'bass' || layer.stem === 'drums' ? 0.8
        : layer.stem === 'vocals' ? 0.78 : 0.7;
      energy = Math.max(energy, sampleCurve(source.analysis!.beatMap.energyCurve, sourceTime, source.analysis!.duration, source.analysis!.energy) * weight);
    }
    energyCurve.push(clamp(energy || 0.1, 0.05, 1));
  }
  return {
    layers,
    events,
    sections,
    totalDuration: total,
    targetBpm,
    sampleBeats: settings.sampleBeats,
    style: 'harmonic',
    energyCurve,
    maxSimultaneous: Math.max(0, ...sections.map((section) => activeAt(section.startAt + 0.05).length)),
    harmonyNotes,
    excludedTrackIds: ready.filter((track) => track.id !== host.id && track.id !== guest.id).map((track) => track.id),
    selectedTrackIds: selectedIds,
    blockCount: slots.length,
    variation: 0,
    mode: 'manual',
  };
}

export function buildMashupPlan(
  tracks: Track[],
  selectedIds: string[],
  settings: MashupSettings,
  variation = 0,
): MashupPlan {
  const stemReady = tracks.filter((track) => track.stems && track.analysis && track.buffer);
  if (stemReady.length >= 2) {
    const stemPlan = buildStemAwareMashupPlan(tracks, selectedIds, settings, variation);
    if (stemPlan.mode === 'stem-aware') return stemPlan;
  }
  return buildFullMashupPlan(tracks, selectedIds, settings, variation);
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
  const stemBufferCache = new Map<string, AudioBuffer | null>();

  for (let i = 0; i < plan.layers.length; i++) {
    const layer = plan.layers[i];
    const track = trackMap.get(layer.trackId);
    const fullBuffer = track?.buffer;
    if (!track || !fullBuffer) continue;
    let buffer = fullBuffer;
    if (layer.stem && layer.stem !== 'full') {
      const stem = track.stems?.[layer.stem];
      const key = `${layer.trackId}:${layer.stem}`;
      let stemBuffer = stemBufferCache.get(key);
      if (stemBuffer === undefined) {
        stemBuffer = null;
        if (stem && stem.left.length > 0 && stem.right.length > 0) {
          const stemLength = Math.min(stem.left.length, stem.right.length);
          stemBuffer = offline.createBuffer(2, stemLength, stem.sampleRate);
          const left = new Float32Array(stemLength);
          const right = new Float32Array(stemLength);
          left.set(stem.left.subarray(0, stemLength));
          right.set(stem.right.subarray(0, stemLength));
          stemBuffer.copyToChannel(left, 0);
          stemBuffer.copyToChannel(right, 1);
        }
        stemBufferCache.set(key, stemBuffer);
      }
      if (!stemBuffer) continue;
      buffer = stemBuffer;
    }

    const source = offline.createBufferSource();
    let playbackBuffer = buffer;
    let playbackOffset = layer.inAt;
    let loopStart = layer.inAt;
    let loopEnd = layer.loopEnd;
    if (layer.looped && layer.loopEnd !== undefined) {
      const key = `${layer.trackId}:${layer.stem ?? 'full'}:${layer.inAt}:${layer.loopEnd}`;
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
