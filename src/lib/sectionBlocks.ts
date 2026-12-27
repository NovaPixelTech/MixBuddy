import { formatTime, makeIdColor, uid } from './audio';
import { areKeysCompatible, type MusicalKey } from './key';
import type { Track } from '../types';

/** One intact, unmodified region of an imported track as labeled by LinkSeg. */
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

/** An instance of a block in the user's arrangement (blocks can repeat). */
export type SequenceEntry = {
  instanceId: string;
  block: SectionBlock;
};

export type BlockSlot = {
  entry: SequenceEntry;
  startAt: number; // position in the arrangement timeline
  endAt: number; // startAt + block duration (before any following overlap)
  fadeIn: number;
  fadeOut: number;
};

export type BlockTransition = {
  index: number; // transition into sequence[index]
  compatible: boolean;
  bpmDeltaPercent: number;
  note: string;
};

export const CROSSFADE_OPTIONS = [
  { id: 'cut', label: 'Hard cut', seconds: 0, desc: 'Exact whole sections, no overlap' },
  { id: 'short', label: 'Short blend', seconds: 0.25, desc: '0.25 s equal-power crossfade' },
  { id: 'smooth', label: 'Smooth blend', seconds: 0.6, desc: '0.6 s equal-power crossfade' },
] as const;

export type CrossfadeId = (typeof CROSSFADE_OPTIONS)[number]['id'];

export function crossfadeSecondsFor(id: CrossfadeId): number {
  return CROSSFADE_OPTIONS.find((option) => option.id === id)?.seconds ?? 0;
}

const MIN_SECTION_SECONDS = 2;

/** Turns LinkSeg's whole regions into playable blocks without slicing, pitch
 *  shifting or time-stretching the original audio. */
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

export function makeSequenceEntry(block: SectionBlock): SequenceEntry {
  return { instanceId: uid(), block };
}

/** Lays blocks end to end on one timeline, with symmetric equal-power overlap
 *  at block boundaries when a crossfade is selected. */
export function layoutBlocks(sequence: SequenceEntry[], crossfadeSeconds: number): {
  slots: BlockSlot[];
  totalDuration: number;
} {
  const overlaps = sequence.slice(0, -1).map((entry, i) => Math.min(
    crossfadeSeconds,
    entry.block.duration * 0.4,
    sequence[i + 1].block.duration * 0.4,
  ));
  let cursor = 0;
  const slots: BlockSlot[] = sequence.map((entry, i) => {
    const fadeIn = i > 0 ? overlaps[i - 1] : 0;
    const fadeOut = i < sequence.length - 1 ? overlaps[i] : 0;
    const startAt = cursor;
    const endAt = startAt + entry.block.duration;
    cursor = endAt - fadeOut;
    return { entry, startAt, endAt, fadeIn, fadeOut };
  });
  return { slots, totalDuration: Math.max(0, cursor) };
}

/** Equal-power amplitude at a point in a block's playback window. */
function slotGain(slot: BlockSlot, time: number): number {
  const inFactor = slot.fadeIn > 0
    ? Math.sin(Math.max(0, Math.min(1, (time - slot.startAt) / slot.fadeIn)) * Math.PI / 2)
    : 1;
  const outFactor = slot.fadeOut > 0
    ? Math.sin(Math.max(0, Math.min(1, (slot.endAt - time) / slot.fadeOut)) * Math.PI / 2)
    : 1;
  return inFactor * outFactor;
}

/** Schedules an equal-power envelope from `fromTimeline` (mapped to `when` in
 *  AudioContext time) to the end of the slot. Works for both live and offline
 *  contexts, including seeking into the middle of a crossfade. */
export function scheduleBlockEnvelope(
  param: AudioParam,
  when: number,
  slot: BlockSlot,
  fromTimeline: number,
): void {
  const begin = Math.max(slot.startAt, fromTimeline);
  const end = slot.endAt;
  if (end - begin < 0.005) return;

  const points = new Set<number>([begin, end]);
  const fadeInEnd = slot.startAt + slot.fadeIn;
  const fadeOutStart = slot.endAt - slot.fadeOut;
  const breakpoints = [
    slot.startAt,
    slot.startAt + slot.fadeIn / 2,
    fadeInEnd,
    fadeOutStart,
    fadeOutStart + slot.fadeOut / 2,
    slot.endAt,
  ];
  for (const point of breakpoints) {
    if (point > begin && point < end) points.add(point);
  }
  const times = [...points].sort((a, b) => a - b);
  times.forEach((time, index) => {
    const value = slotGain(slot, time);
    const at = when + (time - begin);
    if (index === 0) param.setValueAtTime(value, at);
    else param.linearRampToValueAtTime(value, at);
  });
}

/** Harmonic and tempo hints between adjacent blocks. Keys are never changed. */
export function inspectBlockTransitions(
  sequence: SequenceEntry[],
  keysById: Map<string, MusicalKey>,
  bpmsById: Map<string, number>,
): BlockTransition[] {
  const transitions: BlockTransition[] = [];
  for (let i = 1; i < sequence.length; i++) {
    const previous = sequence[i - 1].block;
    const next = sequence[i].block;
    const a = keysById.get(previous.trackId);
    const b = keysById.get(next.trackId);
    const compatible = a && b ? areKeysCompatible(a, b) : true;
    const aBpm = bpmsById.get(previous.trackId) || previous.bpm;
    const bBpm = bpmsById.get(next.trackId) || next.bpm;
    const bpmDeltaPercent = aBpm && bBpm
      ? Math.abs(aBpm - bBpm) / Math.max(aBpm, bBpm) * 100
      : 0;
    let note = `${previous.keyCamelot} → ${next.keyCamelot} · ${formatTime(previous.end)} → ${formatTime(next.start)}`;
    if (!compatible) {
      note = `Key jump ${previous.keyCamelot} → ${next.keyCamelot} — try a Camelot-compatible block here`;
    } else if (bpmDeltaPercent > 8) {
      note = `Tempo jump ${Math.round(aBpm)} → ${Math.round(bBpm)} BPM (${bpmDeltaPercent.toFixed(0)}%) — original speeds, no time-stretch`;
    }
    transitions.push({ index: i, compatible, bpmDeltaPercent, note });
  }
  return transitions;
}
