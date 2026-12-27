import { LinkSeg } from './linkseg';
import type { Track, TrackSection } from '../types';

type Progress = (progress: number, message: string) => void;

let linkSegPromise: Promise<LinkSeg> | null = null;

function toMono22050(buffer: AudioBuffer): Float32Array {
  const targetRate = 22050;
  const count = Math.max(1, Math.round(buffer.length * targetRate / buffer.sampleRate));
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  const mono = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const position = i * buffer.sampleRate / targetRate;
    const from = Math.min(left.length - 1, Math.floor(position));
    const to = Math.min(left.length - 1, from + 1);
    const mix = position - from;
    const l = left[from] * (1 - mix) + left[to] * mix;
    const r = right[from] * (1 - mix) + right[to] * mix;
    mono[i] = (l + r) * 0.5;
  }
  return mono;
}

async function getLinkSeg(onProgress: Progress): Promise<LinkSeg> {
  if (!linkSegPromise) {
    linkSegPromise = LinkSeg.load({
      backend: 'auto',
      onProgress: (event) => {
        if (event.phase === 'fetching' && event.total > 0) {
          onProgress(
            Math.min(0.35, 0.35 * event.loaded / event.total),
            `Loading section model · ${Math.round(event.loaded / event.total * 100)}%`,
          );
        } else if (event.phase === 'ready') {
          onProgress(0.35, 'Section model ready');
        }
      },
    }).catch((error: unknown) => {
      linkSegPromise = null;
      throw error;
    });
  }
  return linkSegPromise;
}

/** Runs local LinkSeg section labeling on one imported track. */
export async function analyzeTrackStructure(
  track: Track,
  onProgress: Progress = () => undefined,
  force = false,
): Promise<TrackSection[]> {
  if (!force && track.sections?.length) return track.sections;
  if (!track.buffer || !track.analysis) return [];
  const beats = track.analysis.beatMap.beatTimes.filter((beat) => beat >= 0 && beat < track.buffer!.duration);
  if (beats.length < 4) return [];

  const model = await getLinkSeg(onProgress);
  onProgress(0.38, `Labeling sections · ${track.name}`);
  const sections = await model.analyze({
    audio: toMono22050(track.buffer),
    sampleRate: 22050,
    beats,
    peakWindowSeconds: 8,
    mergeRepeatedLabels: true,
  });
  return sections.map((section) => ({
    start: Math.max(0, section.start),
    end: Math.min(track.buffer!.duration, section.end),
    label: section.label.toLowerCase(),
  }));
}

/** Runs section labeling sequentially to keep browser memory predictable. */
export async function analyzeTrackStructures(
  tracks: Track[],
  onProgress: Progress = () => undefined,
  force = false,
): Promise<Track[]> {
  const result: Track[] = [];
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    if (!force && track.sections?.length) {
      result.push(track);
      continue;
    }
    const base = 0.05 + (i / Math.max(1, tracks.length)) * 0.25;
    const sections = await analyzeTrackStructure(track, (progress, message) => {
      onProgress(base + progress * 0.25 / Math.max(1, tracks.length), message);
    }, force);
    result.push(sections.length ? { ...track, sections } : track);
  }
  return result;
}

export function sectionAt(track: Track, time: number): TrackSection | null {
  return track.sections?.find((section) => time >= section.start && time < section.end) ?? null;
}
