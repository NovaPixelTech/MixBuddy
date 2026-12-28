import { clamp } from './audio';
import type { SectionBlock } from './sectionBlocks';

/** A whole section prepared for the shared mashup tempo. `offset`/`duration`
 *  are in the (possibly stretched) buffer's own time. */
export type PreparedSection = {
  buffer: AudioBuffer;
  offset: number;
  duration: number;
  factor: number; // stretched duration / source duration
  stretched: boolean;
};

/** Duration scale needed to map `sourceBpm` to `targetBpm`. */
export function tempoStretchFactor(sourceBpm: number, targetBpm: number): number {
  if (!sourceBpm || !targetBpm || !isFinite(sourceBpm) || !isFinite(targetBpm)) return 1;
  return clamp(sourceBpm / targetBpm, 0.5, 2);
}

function createBuffer(
  length: number,
  channels: number,
  sampleRate: number,
): AudioBuffer {
  if (typeof AudioBuffer !== 'undefined') {
    return new AudioBuffer({ length, numberOfChannels: channels, sampleRate });
  }
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  return ctx.createBuffer(channels, length, sampleRate);
}

const FRAME = 2048;
const HOP_OUT = FRAME / 2;
const OVERLAP = FRAME - HOP_OUT;

/** Pitch-preserving WSOLA (windowed synchronous overlap-add) time stretch.
 *  Keeps the musical key and every original sample's content intact while
 *  scaling duration, so all sections can share one exact tempo. Anchor
 *  positions are found on the mono mix so stereo phase stays coherent. */
function computeAnchors(mono: Float32Array, factor: number): Int32Array {
  const outLength = Math.max(1, Math.round(mono.length * factor));
  const frames = Math.ceil(outLength / HOP_OUT);
  const anchors = new Int32Array(frames);
  const hopIn = HOP_OUT / factor;
  const search = Math.min(384, Math.round(HOP_OUT * 0.4));
  const coarseStep = 8;
  const decim = 4;
  const maxStart = Math.max(0, mono.length - FRAME);

  let prevPos = 0;
  for (let frame = 0; frame < frames; frame++) {
    const ideal = Math.round(frame * hopIn);
    let start = Math.min(ideal, maxStart);
    if (frame > 0 && maxStart > 0) {
      const ref = prevPos + HOP_OUT;
      let bestDelta = 0;
      let bestErr = Infinity;
      const minDelta = Math.max(-search, -ideal);
      const maxDelta = Math.min(search, maxStart - ideal);
      // Coarse waveform-similarity search keeps the overlap phase-continuous.
      for (let d = minDelta; d <= maxDelta; d += coarseStep) {
        const cand = ideal + d;
        let err = 0;
        for (let i = 0; i < OVERLAP; i += decim) {
          const diff = mono[ref + i] - mono[cand + i];
          err += diff * diff;
        }
        if (err < bestErr) {
          bestErr = err;
          bestDelta = d;
        }
      }
      // Fine refinement around the best coarse candidate.
      const fineMin = Math.max(minDelta, bestDelta - coarseStep);
      const fineMax = Math.min(maxDelta, bestDelta + coarseStep);
      for (let d = fineMin; d <= fineMax; d += 2) {
        const cand = ideal + d;
        let err = 0;
        for (let i = 0; i < OVERLAP; i += decim) {
          const diff = mono[ref + i] - mono[cand + i];
          err += diff * diff;
        }
        if (err < bestErr) {
          bestErr = err;
          bestDelta = d;
        }
      }
      start = clamp(ideal + bestDelta, 0, maxStart);
    }
    anchors[frame] = start;
    prevPos = start;
  }
  return anchors;
}

/** Hann overlap-add using the shared anchor positions. */
function olaWithAnchors(
  input: Float32Array,
  anchors: Int32Array,
  outLength: number,
): Float32Array<ArrayBuffer> {
  const out = new Float32Array(outLength + FRAME);
  const windowSum = new Float32Array(outLength + FRAME);
  for (let frame = 0; frame < anchors.length; frame++) {
    const outPos = frame * HOP_OUT;
    if (outPos >= out.length) break;
    const start = anchors[frame];
    for (let i = 0; i < FRAME; i++) {
      const idx = outPos + i;
      if (idx >= out.length || start + i >= input.length) break;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
      out[idx] += input[start + i] * w;
      windowSum[idx] += w;
    }
  }
  const fade = Math.min(512, Math.floor(outLength / 8));
  for (let i = 0; i < outLength; i++) {
    let value = windowSum[i] > 1e-6 ? out[i] / windowSum[i] : 0;
    if (i < fade) value *= i / fade;
    if (i >= outLength - fade) value *= (outLength - i) / fade;
    out[i] = clamp(value, -1, 1);
  }
  return new Float32Array(out.subarray(0, outLength));
}

/** Stretches one whole source region (no slicing beyond its LinkSeg bounds). */
export function timeStretchSection(
  buffer: AudioBuffer,
  start: number,
  duration: number,
  factor: number,
): AudioBuffer {
  const sampleRate = buffer.sampleRate;
  const channels = Math.min(2, buffer.numberOfChannels);
  const from = Math.max(0, Math.floor(start * sampleRate));
  const count = Math.max(1, Math.min(buffer.length - from, Math.round(duration * sampleRate)));
  const outLength = Math.max(1, Math.round(count * factor));
  const result = createBuffer(outLength, channels, sampleRate);

  const mono = new Float32Array(count);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < count; i++) mono[i] += data[i] / channels;
  }
  const anchors = computeAnchors(mono, factor);

  for (let c = 0; c < channels; c++) {
    const input = buffer.getChannelData(c);
    const segment = new Float32Array(count);
    for (let i = 0; i < count; i++) segment[i] = input[from + i];
    result.copyToChannel(olaWithAnchors(segment, anchors, outLength), c);
  }
  return result;
}

/** Prepares every block needed by the arrangement at the shared tempo.
 *  Caches results for the same (block, targetBpm) and yields to the UI
 *  between sections so the browser stays responsive. */
export async function prepareBeatmappedSections(
  blocks: SectionBlock[],
  originalsById: Map<string, AudioBuffer>,
  targetBpm: number | null,
  cache: Map<string, PreparedSection>,
  onProgress?: (progress: number) => void,
): Promise<Map<string, PreparedSection>> {
  const prepared = new Map<string, PreparedSection>();
  const unique = new Map<string, SectionBlock>();
  for (const block of blocks) unique.set(block.id, block);
  const list = [...unique.values()];

  for (let i = 0; i < list.length; i++) {
    const block = list[i];
    const original = originalsById.get(block.trackId);
    if (!original) continue;
    const factor = targetBpm && block.bpm ? tempoStretchFactor(block.bpm, targetBpm) : 1;
    const key = `${block.id}@${factor.toFixed(4)}`;
    const cached = cache.get(key);
    if (cached) {
      prepared.set(block.id, cached);
    } else if (Math.abs(factor - 1) < 0.002) {
      const entry: PreparedSection = {
        buffer: original,
        offset: block.start,
        duration: Math.min(block.duration, Math.max(0, original.duration - block.start)),
        factor: 1,
        stretched: false,
      };
      cache.set(key, entry);
      prepared.set(block.id, entry);
    } else {
      const buffer = timeStretchSection(original, block.start, block.duration, factor);
      const entry: PreparedSection = {
        buffer,
        offset: 0,
        duration: buffer.duration,
        factor,
        stretched: true,
      };
      cache.set(key, entry);
      prepared.set(block.id, entry);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    onProgress?.((i + 1) / Math.max(1, list.length));
  }
  return prepared;
}
