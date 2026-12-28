import { formatTime, makeIdColor, uid } from './audio';
import { areKeysCompatible, type MusicalKey } from './key';
import type { Track } from '../types';

/** One intact region of an imported track as labeled by LinkSeg. */
export type SectionBlock = {
  id: string;
  trackId: string;
  trackName: string;
  label: string;
  start: number;
  end: number;
  duration: number;
  bpm: number;
  keyCamelot: string;
  mood: string;
  energy: number;
  color: string;
};

export const JOIN_OPTIONS = [
  { id: 'cut', label: 'Hard cut', seconds: 0, desc: 'Exact whole sections, no overlap' },
  { id: 'short', label: 'Short blend', seconds: 0.25, desc: '0.25 s equal-power crossfade' },
  { id: 'smooth', label: 'Smooth blend', seconds: 0.6, desc: '0.6 s equal-power crossfade' },
] as const;

export type JoinId = (typeof JOIN_OPTIONS)[number]['id'];

export const VOLUME_CURVES = [
  { id: 'flat', label: 'Flat', desc: 'Steady level' },
  { id: 'fade-in', label: 'Fade in', desc: 'Rises into the block' },
  { id: 'fade-out', label: 'Fade out', desc: 'Eases out of the block' },
  { id: 'swell', label: 'Swell', desc: 'Fades in and out' },
  { id: 'custom', label: 'Custom', desc: 'Hand-drawn live volume curve' },
] as const;

export type VolumeCurve = (typeof VOLUME_CURVES)[number]['id'];

/** Resolution of each block's drawable volume envelope. */
export const ENVELOPE_POINTS = 21;
export const DEFAULT_LEVEL = 0.9;

function equalPowerRamp(ratio: number): number {
  return Math.sin(Math.max(0, Math.min(1, ratio)) * Math.PI / 2);
}

/** Builds the 0..1 gain envelope for a named curve preset. */
export function makeEnvelope(curve: VolumeCurve, level = DEFAULT_LEVEL): number[] {
  return Array.from({ length: ENVELOPE_POINTS }, (_, i) => {
    const ratio = i / (ENVELOPE_POINTS - 1);
    let shape = 1;
    if (curve === 'fade-in') shape = equalPowerRamp(ratio);
    else if (curve === 'fade-out') shape = equalPowerRamp(1 - ratio);
    else if (curve === 'swell') shape = equalPowerRamp(Math.min(ratio * 2, (1 - ratio) * 2));
    return Math.round(level * shape * 1000) / 1000;
  });
}

/** Linear interpolation of an envelope at 0..1 through the block. */
export function sampleEnvelope(envelope: number[] | undefined, ratio: number): number {
  if (!envelope?.length) return DEFAULT_LEVEL;
  const clamped = Math.max(0, Math.min(1, ratio));
  const pos = clamped * (envelope.length - 1);
  const low = Math.floor(pos);
  const high = Math.min(envelope.length - 1, low + 1);
  const frac = pos - low;
  return envelope[low] * (1 - frac) + envelope[high] * frac;
}

/** A block instance placed on one deck, with its own join, volume curve and
 *  optional explicit timeline start (set by dragging on the timeline). */
export type DeckBlock = {
  instanceId: string;
  block: SectionBlock;
  join: JoinId;
  envelope: number[]; // 0..1 gain at evenly spaced points through the block
  curve: VolumeCurve;
  startAt?: number; // explicit timeline start when arranged by drag
};

/** One independent deck/lane of whole-section blocks, running in parallel. */
export type MashupDeck = {
  id: string;
  name: string;
  startAt: number; // offset into the arrangement timeline
  blocks: DeckBlock[];
};

export type ScheduledClip = {
  entry: DeckBlock;
  deckId: string;
  startAt: number; // absolute arrangement time
  endAt: number;
  duration: number; // beatmapped duration on the arrangement timeline
  stretchFactor: number; // beatmapped duration / original duration
  fadeIn: number; // equal-power join fade at the start
  fadeOut: number; // equal-power join fade at the end
};

export type ArrangementHint = {
  kind: 'join' | 'overlap';
  label: string;
  note: string;
};

export const MAX_DECKS = 4;

export function joinSecondsFor(id: JoinId): number {
  return JOIN_OPTIONS.find((option) => option.id === id)?.seconds ?? 0;
}

export function makeDeck(id: string, name: string): MashupDeck {
  return { id, name, startAt: 0, blocks: [] };
}

export function makeDeckBlock(block: SectionBlock, join: JoinId = 'short'): DeckBlock {
  return { instanceId: uid(), block, join, envelope: makeEnvelope('flat'), curve: 'flat' };
}

const MIN_SECTION_SECONDS = 2;

/** Turns LinkSeg's whole regions into playable blocks without slicing or pitch
 *  shifting; optional beatmapping scales duration while preserving key. */
export function buildSectionBlocks(tracks: Track[]): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  for (const track of tracks) {
    if (!track.buffer || !track.sections?.length) continue;
    const analysis = track.analysis;
    const maxEnd = track.buffer.duration;
    track.sections.forEach((section, index) => {
      const start = Math.max(0, Math.min(section.start, maxEnd));
      const end = Math.max(start, Math.min(section.end, maxEnd));
      const duration = end - start;
      if (duration < MIN_SECTION_SECONDS) return;
      blocks.push({
        id: `${track.id}:${index}:${start.toFixed(2)}`,
        trackId: track.id,
        trackName: track.name,
        label: section.label.toLowerCase(),
        start,
        end,
        duration,
        bpm: analysis?.bpm ?? 0,
        keyCamelot: analysis?.key.camelot ?? '—',
        mood: analysis?.mood ?? 'unknown',
        energy: analysis?.energy ?? 0.5,
        color: makeIdColor(track.id),
      });
    });
  }
  return blocks;
}

/** Lays out every deck on a shared timeline. Blocks are beatmapped to
 *  `targetBpm` (pitch-preserving) when supplied; a block's `join` sets its
 *  overlap with the previous block on the same deck (or its entry fade-in if
 *  it is the first block on that deck). A block with an explicit `startAt`
 *  (placed by dragging) overrides the sequential cursor. */
export function layoutDecks(decks: MashupDeck[], targetBpm: number | null = null): {
  clips: ScheduledClip[];
  totalDuration: number;
} {
  const clips: ScheduledClip[] = [];
  const factorFor = (block: SectionBlock) => targetBpm && block.bpm
    ? Math.max(0.5, Math.min(2, block.bpm / targetBpm)) : 1;
  for (const deck of decks) {
    const blocks = deck.blocks;
    if (!blocks.length) continue;
    const durations = blocks.map((entry) => entry.block.duration * factorFor(entry.block));
    const desiredOverlaps = blocks.slice(1).map((entry, i) => Math.min(
      joinSecondsFor(entry.join),
      durations[i] * 0.4,
      durations[i + 1] * 0.4,
    ));
    const placed: Array<{ startAt: number; endAt: number }> = [];
    let cursor = Math.max(0, deck.startAt);
    blocks.forEach((entry, i) => {
      const startAt = entry.startAt !== undefined ? Math.max(0, entry.startAt) : cursor;
      const endAt = startAt + durations[i];
      placed.push({ startAt, endAt });
      cursor = endAt - (desiredOverlaps[i] ?? 0);
    });
    const actualOverlaps = placed.slice(0, -1).map((current, i) => {
      const next = placed[i + 1];
      return Math.min(
        desiredOverlaps[i] ?? 0,
        Math.max(0, Math.min(current.endAt, next.endAt) - Math.max(current.startAt, next.startAt)),
      );
    });
    blocks.forEach((entry, i) => {
      const duration = durations[i];
      const { startAt, endAt } = placed[i];
      clips.push({
        entry,
        deckId: deck.id,
        startAt,
        endAt,
        duration,
        stretchFactor: factorFor(entry.block),
        fadeIn: i === 0
          ? Math.min(joinSecondsFor(entry.join), duration * 0.4)
          : actualOverlaps[i - 1],
        fadeOut: actualOverlaps[i] ?? 0,
      });
    });
  }
  const totalDuration = clips.reduce((max, clip) => Math.max(max, clip.endAt), 0);
  return { clips, totalDuration };
}

/** Combined gain from the block's editable volume envelope and its join fades. */
export function clipGain(clip: ScheduledClip, time: number): number {
  const joinIn = clip.fadeIn > 0
    ? equalPowerRamp((time - clip.startAt) / clip.fadeIn) : 1;
  const joinOut = clip.fadeOut > 0
    ? equalPowerRamp((clip.endAt - time) / clip.fadeOut) : 1;
  return sampleEnvelope(clip.entry.envelope, (time - clip.startAt) / Math.max(0.001, clip.duration))
    * joinIn * joinOut;
}

/** Schedules the level/curve/join envelope from `fromTimeline` (mapped to
 *  `when` in AudioContext time) to the clip's end. Works for live and offline
 *  contexts, including seeking into the middle of a fade. */
export function scheduleClipEnvelope(
  param: AudioParam,
  when: number,
  clip: ScheduledClip,
  fromTimeline: number,
): void {
  const begin = Math.max(clip.startAt, fromTimeline);
  const end = clip.endAt;
  if (end - begin < 0.005) return;

  const points = new Set<number>([begin, end]);
  const fadeInEnd = clip.startAt + clip.fadeIn;
  const fadeOutStart = clip.endAt - clip.fadeOut;
  const breakpoints = [
    clip.startAt,
    clip.startAt + clip.fadeIn / 2,
    fadeInEnd,
    fadeOutStart,
    fadeOutStart + clip.fadeOut / 2,
    clip.endAt,
  ];
  for (const point of breakpoints) {
    if (point > begin && point < end) points.add(point);
  }
  const envelope = clip.entry.envelope;
  if (envelope?.length > 1) {
    for (let i = 0; i < envelope.length; i++) {
      const point = clip.startAt + (i / (envelope.length - 1)) * clip.duration;
      if (point > begin && point < end) points.add(point);
    }
  }
  const times = [...points].sort((a, b) => a - b);
  times.forEach((time, index) => {
    const value = clipGain(clip, time);
    const at = when + (time - begin);
    if (index === 0) param.setValueAtTime(value, at);
    else param.linearRampToValueAtTime(value, at);
  });
}

/** Flags incompatible keys or large tempo jumps between adjacent blocks on a
 *  deck and between blocks playing simultaneously on different decks. */
export function inspectArrangementHints(
  decks: MashupDeck[],
  keysById: Map<string, MusicalKey>,
  bpmsById: Map<string, number>,
  targetBpm: number | null = null,
): ArrangementHint[] {
  const hints: ArrangementHint[] = [];
  const check = (kind: ArrangementHint['kind'], label: string, a: SectionBlock, b: SectionBlock) => {
    const keyA = keysById.get(a.trackId);
    const keyB = keysById.get(b.trackId);
    const compatible = keyA && keyB ? areKeysCompatible(keyA, keyB) : true;
    const bpmA = targetBpm || bpmsById.get(a.trackId) || a.bpm;
    const bpmB = targetBpm || bpmsById.get(b.trackId) || b.bpm;
    const delta = bpmA && bpmB ? Math.abs(bpmA - bpmB) / Math.max(bpmA, bpmB) * 100 : 0;
    if (!compatible) {
      hints.push({ kind, label, note: `Key jump ${a.keyCamelot} → ${b.keyCamelot} — try a Camelot-compatible block` });
    }
    if (delta > 8) {
      hints.push({ kind, label, note: `Tempo jump ${Math.round(bpmA)} → ${Math.round(bpmB)} BPM (${delta.toFixed(0)}%) — enable beatmapping to match tempos` });
    }
  };

  for (const deck of decks) {
    for (let i = 1; i < deck.blocks.length; i++) {
      check('join', `${deck.name} · block ${i} → ${i + 1}`, deck.blocks[i - 1].block, deck.blocks[i].block);
    }
  }

  const { clips } = layoutDecks(decks, targetBpm);
  const seen = new Set<string>();
  for (let i = 0; i < clips.length; i++) {
    for (let j = i + 1; j < clips.length; j++) {
      const a = clips[i];
      const b = clips[j];
      if (a.deckId === b.deckId) continue;
      const overlap = Math.min(a.endAt, b.endAt) - Math.max(a.startAt, b.startAt);
      if (overlap < 0.5) continue;
      const key = `${a.deckId}:${b.deckId}:${Math.round(Math.max(a.startAt, b.startAt) / 5)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      check('overlap', `Simultaneous at ${formatTime(Math.max(a.startAt, b.startAt))}`, a.entry.block, b.entry.block);
    }
  }
  return hints;
}
