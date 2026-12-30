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
  { id: 'cut', label: 'Hard cut', seconds: 0, desc: 'Instant back-to-back, no gap or overlap' },
  { id: 'short', label: 'Short blend', seconds: 0.25, desc: '0.25 s entry fade-in, no overlap' },
  { id: 'smooth', label: 'Smooth blend', seconds: 0.6, desc: '0.6 s entry fade-in, no overlap' },
] as const;

export type JoinId = (typeof JOIN_OPTIONS)[number]['id'];

export const VOLUME_CURVES = [
  { id: 'auto', label: 'Auto mix', desc: 'Balances simultaneous blocks to 100% combined' },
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

/** A block instance placed on one deck, with its own join and volume curve.
 *  Blocks on a deck always run back-to-back from `deck.startAt` (gapless). */
export type DeckBlock = {
  instanceId: string;
  block: SectionBlock;
  join: JoinId;
  envelope: number[]; // 0..1 gain at evenly spaced points through the block
  curve: VolumeCurve; // 'auto' auto-balances with simultaneous blocks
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

export function makeDeckBlock(block: SectionBlock, join: JoinId = 'cut'): DeckBlock {
  return { instanceId: uid(), block, join, envelope: makeEnvelope('auto'), curve: 'auto' };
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

function snapBoundary(value: number, points: number[], threshold = 0.75): number {
  let best = value;
  let bestDist = threshold;
  for (const point of points) {
    const dist = Math.abs(point - value);
    if (dist < bestDist) {
      bestDist = dist;
      best = point;
    }
  }
  return Math.round(Math.max(0, best) * 1000) / 1000;
}

function boundaryPoints(decks: MashupDeck[], targetBpm: number | null, excludeDeckId?: string): number[] {
  const points = new Set<number>([0]);
  const layout = layoutDecks(decks, targetBpm);
  for (const clip of layout.clips) {
    if (excludeDeckId && clip.deckId === excludeDeckId) continue;
    points.add(Math.round(clip.startAt * 1000) / 1000);
    points.add(Math.round(clip.endAt * 1000) / 1000);
  }
  for (const deck of decks) {
    if (excludeDeckId && deck.id === excludeDeckId) continue;
    points.add(Math.round(Math.max(0, deck.startAt) * 1000) / 1000);
  }
  return [...points].sort((a, b) => a - b);
}

/** Finds the insertion position on `deckId` that magnets a drop at `rawStart`.
 *  Slots are the deck's block boundaries (gapless). */
export function magneticSlot(
  decks: MashupDeck[],
  deckId: string,
  rawStart: number,
  targetBpm: number | null = null,
): { index: number; startAt: number } {
  const deck = decks.find((item) => item.id === deckId);
  if (!deck) return { index: 0, startAt: Math.max(0, rawStart) };
  const factorFor = (block: SectionBlock) => targetBpm && block.bpm
    ? Math.max(0.5, Math.min(2, block.bpm / targetBpm)) : 1;
  let cursor = Math.max(0, deck.startAt);
  const slotStarts: number[] = [cursor];
  for (const entry of deck.blocks) {
    cursor += entry.block.duration * factorFor(entry.block);
    slotStarts.push(cursor);
  }
  let bestIndex = 0;
  let bestDist = Infinity;
  slotStarts.forEach((start, index) => {
    const dist = Math.abs(start - rawStart);
    if (dist < bestDist - 1e-9) {
      bestDist = dist;
      bestIndex = index;
    }
  });
  return { index: bestIndex, startAt: slotStarts[bestIndex] };
}

/** Magnetic drop: moves (or, when `copy` is true, copies) a block onto the
 *  target deck at a magneted position. Reordering within a deck snaps to the
 *  nearest block boundary (gapless). Placing at index 0 can also shift the
 *  deck's startAt (snapped to other deck boundaries when close) so a deck's
 *  whole sequence can be moved left/right in time. */
export function arrangeDraggedBlock(
  decks: MashupDeck[],
  instanceId: string,
  rawStart: number,
  toDeckId: string | undefined,
  targetBpm: number | null = null,
  copy = false,
  copyInstanceId?: string,
): { decks: MashupDeck[]; startAt: number; deckId: string } {
  const sourceDeck = decks.find((deck) => deck.blocks.some((item) => item.instanceId === instanceId));
  const entry = sourceDeck?.blocks.find((item) => item.instanceId === instanceId);
  if (!sourceDeck || !entry) {
    return { decks, startAt: 0, deckId: toDeckId ?? sourceDeck?.id ?? '' };
  }
  const destinationId = toDeckId ?? sourceDeck.id;
  const tempId = copyInstanceId ?? uid();
  // Remove the previous temporary copy (if any); remove original only for moves.
  const base = decks.map((deck) => ({
    ...deck,
    blocks: deck.blocks.filter((item) => {
      if (item.instanceId === copyInstanceId && copyInstanceId) return false;
      if (!copy && item.instanceId === instanceId) return false;
      return true;
    }),
  }));

  const slot = magneticSlot(base, destinationId, rawStart, targetBpm);
  const placed: DeckBlock = copy
    ? { ...entry, instanceId: tempId, envelope: [...entry.envelope] }
    : entry;

  const destBase = base.find((d) => d.id === destinationId);
  const sameDeckMove = !copy && sourceDeck.id === destinationId;
  const originalIndex = sourceDeck.blocks.findIndex((b) => b.instanceId === instanceId);
  const preservesOrder = sameDeckMove && slot.index === originalIndex;
  const destIsEmpty = (destBase?.blocks.length ?? 0) === 0;

  let nextStartAt: number | undefined;
  const points = boundaryPoints(base, targetBpm, destinationId);
  // Snap the block the user is holding to nearby other-deck boundaries, then
  // back out the corresponding deck start so its whole sequence stays gapless.
  const snappedBlockStart = snapBoundary(rawStart, points, 0.75);
  const blockStartDelta = snappedBlockStart - rawStart;
  const currentStart = destBase?.startAt ?? 0;
  const requestedStart = Math.max(0, rawStart + blockStartDelta);
  const movedMeaningfully = Math.abs(requestedStart - currentStart) > 0.35
    || Math.abs(rawStart - currentStart) > 0.35;

  // Shift deck start only when the user's drag moves the deck's sequence start
  // (an empty destination, or a same-deck drag that keeps its block order).
  // Cross-deck drops onto a non-empty deck magnet into its sequence instead.
  if (destIsEmpty && movedMeaningfully) {
    nextStartAt = requestedStart;
  } else if (sameDeckMove && preservesOrder && movedMeaningfully) {
    const factorFor = (block: SectionBlock) => targetBpm && block.bpm
      ? Math.max(0.5, Math.min(2, block.bpm / targetBpm)) : 1;
    let prefix = 0;
    for (let i = 0; i < slot.index; i++) {
      prefix += destBase!.blocks[i].block.duration * factorFor(destBase!.blocks[i].block);
    }
    nextStartAt = Math.max(0, Math.round((requestedStart - prefix) * 1000) / 1000);
  }

  const next = base.map((deck) => {
    if (deck.id !== destinationId) return deck;
    return {
      ...deck,
      startAt: nextStartAt !== undefined ? nextStartAt : deck.startAt,
      blocks: [...deck.blocks.slice(0, slot.index), placed, ...deck.blocks.slice(slot.index)],
    };
  });
  const finalDeck = next.find((d) => d.id === destinationId);
  const actualStart = finalDeck
    ? layoutDecks([finalDeck], targetBpm).clips.find((c) => c.entry.instanceId === placed.instanceId)?.startAt ?? slot.startAt
    : slot.startAt;
  return { decks: next, startAt: actualStart, deckId: destinationId };
}

/** Lays out every deck on a shared timeline with no gaps or overlaps within a
 *  deck: each block starts exactly when the previous block on that deck ends
 *  (blocks are beatmapped to `targetBpm` when supplied). Join options shape the
 *  entry fade without overlapping the previous block. Auto-mix curves level
 *  simultaneous blocks so their combined volume is 100%. */
export function layoutDecks(decks: MashupDeck[], targetBpm: number | null = null): {
  clips: ScheduledClip[];
  totalDuration: number;
} {
  const rawClips: ScheduledClip[] = [];
  const factorFor = (block: SectionBlock) => targetBpm && block.bpm
    ? Math.max(0.5, Math.min(2, block.bpm / targetBpm)) : 1;
  for (const deck of decks) {
    let cursor = Math.max(0, deck.startAt);
    for (const entry of deck.blocks) {
      const duration = entry.block.duration * factorFor(entry.block);
      const startAt = cursor;
      const endAt = startAt + duration;
      rawClips.push({
        entry,
        deckId: deck.id,
        startAt,
        endAt,
        duration,
        stretchFactor: factorFor(entry.block),
        fadeIn: Math.min(joinSecondsFor(entry.join), duration * 0.35),
        fadeOut: 0,
      });
      cursor = endAt;
    }
  }
  const clips = rawClips.map((clip) => {
    if (clip.entry.curve !== 'auto') return clip;
    const envelope = Array.from({ length: ENVELOPE_POINTS }, (_, i) => {
      const ratio = i / (ENVELOPE_POINTS - 1);
      const t = clip.startAt + 0.001 + ratio * Math.max(0, clip.duration - 0.002);
      let active = 0;
      for (const other of rawClips) {
        if (other.startAt <= t && t < other.endAt) active++;
      }
      return Math.round((1 / Math.max(1, active)) * 1000) / 1000;
    });
    return { ...clip, entry: { ...clip.entry, envelope } };
  });
  const totalDuration = rawClips.reduce((max, clip) => Math.max(max, clip.endAt), 0);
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
