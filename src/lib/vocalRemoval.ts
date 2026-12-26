import type { StemPair, TrackStems } from '../types';

export type { StemPair, TrackStems } from '../types';

const MODEL_URL =
  'https://huggingface.co/timcsy/demucs-web-onnx/resolve/92e33df61cfc9eb820272aaa62d2ef6dcf4d950d/htdemucs_embedded.onnx';
const MODEL_SAMPLE_RATE = 44100;
const MODEL_SEGMENT_SAMPLES = 343980;
const MODEL_SEGMENT_OVERLAP = 0.25;
const MODEL_SEGMENT_STRIDE = Math.floor(MODEL_SEGMENT_SAMPLES * (1 - MODEL_SEGMENT_OVERLAP));

export type VocalStemMode = 'instrumental' | 'vocals';
export type VocalRemovalProgress = (progress: number, message: string) => void;
type WorkerReply =
  | { id: number; type: 'progress'; loaded: number; total: number; message?: string }
  | { id: number; type: 'loaded'; backend: string }
  | { id: number; type: 'segment'; left: ArrayBuffer; right: ArrayBuffer }
  | {
      id: number;
      type: 'stems';
      vocalsLeft: ArrayBuffer; vocalsRight: ArrayBuffer;
      drumsLeft: ArrayBuffer; drumsRight: ArrayBuffer;
      bassLeft: ArrayBuffer; bassRight: ArrayBuffer;
      otherLeft: ArrayBuffer; otherRight: ArrayBuffer;
    }
  | { id: number; type: 'error'; message: string };

type PendingRequest = {
  resolve: (value: WorkerReply) => void;
  reject: (error: Error) => void;
  onProgress?: (reply: Extract<WorkerReply, { type: 'progress' }>) => void;
};

const IDLE_WORKER_DISPOSE_MS = 15_000;
const STEM_KEYS = ['vocals', 'drums', 'bass', 'other'] as const;

let separationWorker: Worker | null = null;
let idleDisposeTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 0;
const pendingRequests = new Map<number, PendingRequest>();

/** Detects phones/tablets and low-memory devices where a lingering WASM heap is risky. */
export function isMobileOrLowMemoryDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return Boolean(mobileUa || uaData?.mobile || (deviceMemory !== undefined && deviceMemory <= 4));
}

/** All iOS browsers and macOS Safari use WebKit. */
export function isWebKitBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua)
    || (/Safari/i.test(ua) && !/Chrome|Chromium|Edg|Android|Firefox/i.test(ua));
}

function clearIdleDisposal(): void {
  if (idleDisposeTimer !== null) {
    clearTimeout(idleDisposeTimer);
    idleDisposeTimer = null;
  }
}

function scheduleIdleWorkerDisposal(): void {
  clearIdleDisposal();
  if (!isMobileOrLowMemoryDevice() || !separationWorker || pendingRequests.size > 0) return;
  idleDisposeTimer = setTimeout(() => {
    idleDisposeTimer = null;
    if (pendingRequests.size === 0) disposeVocalRemovalWorker();
  }, IDLE_WORKER_DISPOSE_MS);
}

function getSeparationWorker(): Worker {
  clearIdleDisposal();
  if (separationWorker) return separationWorker;

  const worker = new Worker(new URL('./vocalRemoval.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent<WorkerReply>) => {
    const reply = event.data;
    const request = pendingRequests.get(reply.id);
    if (!request) return;
    if (reply.type === 'progress') {
      request.onProgress?.(reply);
      return;
    }
    pendingRequests.delete(reply.id);
    if (reply.type === 'error') request.reject(new Error(reply.message));
    else request.resolve(reply);
    scheduleIdleWorkerDisposal();
  };
  worker.onerror = (event) => {
    clearIdleDisposal();
    const error = new Error(event.message || 'The vocal-separation worker stopped.');
    for (const request of pendingRequests.values()) request.reject(error);
    pendingRequests.clear();
    worker.terminate();
    if (separationWorker === worker) separationWorker = null;
  };
  separationWorker = worker;
  return worker;
}

function sendWorkerRequest(
  type: 'load' | 'segment' | 'segment-stems',
  payload: Record<string, string | ArrayBuffer | VocalStemMode>,
  transfer: Transferable[] = [],
  onProgress?: PendingRequest['onProgress'],
): Promise<WorkerReply> {
  const worker = getSeparationWorker();
  return new Promise((resolve, reject) => {
    const id = ++nextRequestId;
    pendingRequests.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, type, ...payload }, transfer);
  });
}

export function disposeVocalRemovalWorker(): void {
  clearIdleDisposal();
  separationWorker?.terminate();
  separationWorker = null;
  const error = new Error('Vocal separation was interrupted.');
  for (const request of pendingRequests.values()) request.reject(error);
  pendingRequests.clear();
}

function makeWavHeader(sampleCount: number): ArrayBuffer {
  const dataBytes = sampleCount * 2 * 2;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, MODEL_SAMPLE_RATE, true);
  view.setUint32(28, MODEL_SAMPLE_RATE * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);
  return header.buffer as ArrayBuffer;
}

function encodePcm16(
  left: Float32Array,
  right: Float32Array,
  weights: Float32Array,
  count: number,
): ArrayBuffer {
  const bytes = new Uint8Array(count * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    const weight = weights[i];
    const l = weight > 1e-8 ? left[i] / weight : 0;
    const r = weight > 1e-8 ? right[i] / weight : 0;
    view.setInt16(i * 4, Math.round(Math.max(-1, Math.min(1, l)) * 32767), true);
    view.setInt16(i * 4 + 2, Math.round(Math.max(-1, Math.min(1, r)) * 32767), true);
  }
  return bytes.buffer as ArrayBuffer;
}

function interpolate(data: Float32Array, samplePosition: number): number {
  if (data.length === 0) return 0;
  const position = Math.max(0, Math.min(data.length - 1, samplePosition));
  const from = Math.floor(position);
  const to = Math.min(data.length - 1, from + 1);
  const blend = position - from;
  return data[from] * (1 - blend) + data[to] * blend;
}

type Accumulator = {
  left: Float32Array;
  right: Float32Array;
  weights: Float32Array;
  leftChunks: Float32Array[];
  rightChunks: Float32Array[];
  total: number;
};

function makeAccumulator(): Accumulator {
  return {
    left: new Float32Array(MODEL_SEGMENT_SAMPLES),
    right: new Float32Array(MODEL_SEGMENT_SAMPLES),
    weights: new Float32Array(MODEL_SEGMENT_SAMPLES),
    leftChunks: [],
    rightChunks: [],
    total: 0,
  };
}

function pushAccumulatedChunk(acc: Accumulator, count: number): void {
  if (count <= 0) return;
  const left = new Float32Array(count);
  const right = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const weight = acc.weights[i];
    left[i] = weight > 1e-8 ? acc.left[i] / weight : 0;
    right[i] = weight > 1e-8 ? acc.right[i] / weight : 0;
  }
  acc.leftChunks.push(left);
  acc.rightChunks.push(right);
  acc.total += count;
  const remaining = MODEL_SEGMENT_SAMPLES - count;
  acc.left.copyWithin(0, count, MODEL_SEGMENT_SAMPLES);
  acc.right.copyWithin(0, count, MODEL_SEGMENT_SAMPLES);
  acc.weights.copyWithin(0, count, MODEL_SEGMENT_SAMPLES);
  acc.left.fill(0, remaining);
  acc.right.fill(0, remaining);
  acc.weights.fill(0, remaining);
}

function flattenChunks(chunks: Float32Array[], total: number): Float32Array {
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function accumulatorsToPairs(accs: Record<string, Accumulator>): Record<string, StemPair> {
  const result: Record<string, StemPair> = {};
  for (const [key, acc] of Object.entries(accs)) {
    const weightTotal = acc.total;
    result[key] = {
      left: flattenChunks(acc.leftChunks, weightTotal),
      right: flattenChunks(acc.rightChunks, weightTotal),
      sampleRate: MODEL_SAMPLE_RATE,
    };
  }
  return result;
}

async function loadSeparationModel(onProgress: VocalRemovalProgress): Promise<void> {
  onProgress(0.01, 'Starting local vocal-separation model…');
  const loadReply = await sendWorkerRequest('load', { modelUrl: MODEL_URL }, [], (progress) => {
    if (progress.total > 0) {
      const percent = Math.round((progress.loaded / progress.total) * 100);
      onProgress(
        Math.min(0.2, 0.2 * progress.loaded / progress.total),
        `Downloading AI model · ${percent}% (${Math.round(progress.loaded / 1_048_576)} / ${Math.round(progress.total / 1_048_576)} MB)`,
      );
    } else if (progress.message) {
      onProgress(0.15, progress.message);
    }
  });
  if (loadReply.type !== 'loaded') throw new Error('The vocal-separation model did not initialize.');
  onProgress(0.2, `Model ready · ${loadReply.backend}`);
}

async function separateBuffer(
  buffer: AudioBuffer,
  mode: 'instrumental' | 'vocals' | 'stems',
  onProgress: VocalRemovalProgress,
): Promise<Record<string, StemPair>> {
  await loadSeparationModel(onProgress);

  const sourceLeft = buffer.getChannelData(0);
  const sourceRight = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : sourceLeft;
  const totalSamples = Math.max(1, Math.round(buffer.duration * MODEL_SAMPLE_RATE));
  const keys: string[] = mode === 'stems' ? [...STEM_KEYS] : ['output'];
  const accumulators: Record<string, Accumulator> = {};
  for (const key of keys) accumulators[key] = makeAccumulator();

  const segmentCount = Math.ceil(Math.max(0, totalSamples - MODEL_SEGMENT_SAMPLES) / MODEL_SEGMENT_STRIDE) + 1;
  let completed = 0;

  for (let start = 0; start < totalSamples; start += MODEL_SEGMENT_STRIDE) {
    const segmentLength = Math.min(MODEL_SEGMENT_SAMPLES, totalSamples - start);
    const inputLeft = new Float32Array(MODEL_SEGMENT_SAMPLES);
    const inputRight = new Float32Array(MODEL_SEGMENT_SAMPLES);
    for (let i = 0; i < segmentLength; i++) {
      const sourcePosition = ((start + i) * buffer.sampleRate) / MODEL_SAMPLE_RATE;
      inputLeft[i] = interpolate(sourceLeft, sourcePosition);
      inputRight[i] = interpolate(sourceRight, sourcePosition);
    }

    const response = mode === 'stems'
      ? await sendWorkerRequest('segment-stems', {
          left: inputLeft.buffer,
          right: inputRight.buffer,
        }, [inputLeft.buffer, inputRight.buffer])
      : await sendWorkerRequest('segment', {
          left: inputLeft.buffer,
          right: inputRight.buffer,
          output: mode,
        }, [inputLeft.buffer, inputRight.buffer]);

    const outputs: Record<string, { left: Float32Array; right: Float32Array }> = {};
    if (mode === 'stems') {
      if (response.type !== 'stems') throw new Error('A stem-separation segment returned no audio.');
      outputs.vocals = { left: new Float32Array(response.vocalsLeft), right: new Float32Array(response.vocalsRight) };
      outputs.drums = { left: new Float32Array(response.drumsLeft), right: new Float32Array(response.drumsRight) };
      outputs.bass = { left: new Float32Array(response.bassLeft), right: new Float32Array(response.bassRight) };
      outputs.other = { left: new Float32Array(response.otherLeft), right: new Float32Array(response.otherRight) };
    } else {
      if (response.type !== 'segment') throw new Error('A vocal-separation segment returned no audio.');
      outputs.output = { left: new Float32Array(response.left), right: new Float32Array(response.right) };
    }

    const hasPrevious = start > 0;
    const hasNext = start + segmentLength < totalSamples;
    const overlapSamples = MODEL_SEGMENT_SAMPLES - MODEL_SEGMENT_STRIDE;
    const finalizeCount = hasNext ? MODEL_SEGMENT_STRIDE : segmentLength;

    for (const key of keys) {
      const acc = accumulators[key];
      const out = outputs[key];
      for (let i = 0; i < segmentLength; i++) {
        const fadeIn = hasPrevious ? Math.min(1, i / overlapSamples) : 1;
        const fadeOut = hasNext ? Math.min(1, (segmentLength - i) / overlapSamples) : 1;
        const weight = Math.min(fadeIn, fadeOut);
        acc.left[i] += out.left[i] * weight;
        acc.right[i] += out.right[i] * weight;
        acc.weights[i] += weight;
      }
      pushAccumulatedChunk(acc, finalizeCount);
    }

    completed++;
    const action = mode === 'stems'
      ? 'Separating stems'
      : mode === 'vocals' ? 'Extracting vocals' : 'Separating vocals';
    onProgress(0.2 + 0.78 * (completed / segmentCount), `${action} · segment ${completed}/${segmentCount}`);
  }

  onProgress(0.99, 'Preparing separated audio…');
  return accumulatorsToPairs(accumulators);
}

/** Separates vocals/instrumental with HTDemucs, keeping inference on-device and exporting a WAV. */
export async function makeSeparatedStemWav(
  buffer: AudioBuffer,
  output: VocalStemMode,
  onProgress: VocalRemovalProgress,
): Promise<Blob> {
  await loadSeparationModel(onProgress);
  const sourceLeft = buffer.getChannelData(0);
  const sourceRight = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : sourceLeft;
  const totalSamples = Math.max(1, Math.round(buffer.duration * MODEL_SAMPLE_RATE));
  const pcmChunks: ArrayBuffer[] = [];
  const accumulatorLeft = new Float32Array(MODEL_SEGMENT_SAMPLES);
  const accumulatorRight = new Float32Array(MODEL_SEGMENT_SAMPLES);
  const weights = new Float32Array(MODEL_SEGMENT_SAMPLES);
  const segmentCount = Math.ceil(Math.max(0, totalSamples - MODEL_SEGMENT_SAMPLES) / MODEL_SEGMENT_STRIDE) + 1;
  let completed = 0;

  for (let start = 0; start < totalSamples; start += MODEL_SEGMENT_STRIDE) {
    const segmentLength = Math.min(MODEL_SEGMENT_SAMPLES, totalSamples - start);
    const inputLeft = new Float32Array(MODEL_SEGMENT_SAMPLES);
    const inputRight = new Float32Array(MODEL_SEGMENT_SAMPLES);
    for (let i = 0; i < segmentLength; i++) {
      const sourcePosition = ((start + i) * buffer.sampleRate) / MODEL_SAMPLE_RATE;
      inputLeft[i] = interpolate(sourceLeft, sourcePosition);
      inputRight[i] = interpolate(sourceRight, sourcePosition);
    }

    const response = await sendWorkerRequest(
      'segment',
      { left: inputLeft.buffer, right: inputRight.buffer, output },
      [inputLeft.buffer, inputRight.buffer],
    );
    if (response.type !== 'segment') throw new Error('A vocal-separation segment returned no audio.');
    const outputLeft = new Float32Array(response.left);
    const outputRight = new Float32Array(response.right);
    const hasPrevious = start > 0;
    const hasNext = start + segmentLength < totalSamples;
    const overlapSamples = MODEL_SEGMENT_SAMPLES - MODEL_SEGMENT_STRIDE;

    for (let i = 0; i < segmentLength; i++) {
      const fadeIn = hasPrevious ? Math.min(1, i / overlapSamples) : 1;
      const fadeOut = hasNext ? Math.min(1, (segmentLength - i) / overlapSamples) : 1;
      const weight = Math.min(fadeIn, fadeOut);
      accumulatorLeft[i] += outputLeft[i] * weight;
      accumulatorRight[i] += outputRight[i] * weight;
      weights[i] += weight;
    }

    const finalizeCount = hasNext ? MODEL_SEGMENT_STRIDE : segmentLength;
    pcmChunks.push(encodePcm16(accumulatorLeft, accumulatorRight, weights, finalizeCount));
    const remaining = segmentLength - finalizeCount;
    if (remaining > 0) {
      accumulatorLeft.copyWithin(0, finalizeCount, segmentLength);
      accumulatorRight.copyWithin(0, finalizeCount, segmentLength);
      weights.copyWithin(0, finalizeCount, segmentLength);
    }
    accumulatorLeft.fill(0, remaining);
    accumulatorRight.fill(0, remaining);
    weights.fill(0, remaining);

    completed++;
    const action = output === 'vocals' ? 'Extracting vocals' : 'Separating vocals';
    onProgress(0.2 + 0.78 * (completed / segmentCount), `${action} · segment ${completed}/${segmentCount}`);
  }

  onProgress(0.99, output === 'vocals' ? 'Preparing acapella WAV…' : 'Preparing instrumental WAV…');
  return new Blob([makeWavHeader(totalSamples), ...pcmChunks], { type: 'audio/wav' });
}

/** Separates a track into four HTDemucs stems for local stem-aware mashups. */
export async function makeTrackStems(
  buffer: AudioBuffer,
  onProgress: VocalRemovalProgress,
): Promise<TrackStems> {
  const pairs = await separateBuffer(buffer, 'stems', onProgress);
  return {
    vocals: pairs.vocals,
    drums: pairs.drums,
    bass: pairs.bass,
    other: pairs.other,
  };
}
