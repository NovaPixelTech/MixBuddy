import * as ort from 'onnxruntime-web';
import { DemucsProcessor } from 'demucs-web';

type VocalStemMode = 'instrumental' | 'vocals';

type WorkerRequest =
  | { id: number; type: 'load'; modelUrl: string }
  | { id: number; type: 'segment'; left: ArrayBuffer; right: ArrayBuffer; output: VocalStemMode };

type WorkerReply =
  | { id: number; type: 'progress'; loaded: number; total: number; message?: string }
  | { id: number; type: 'loaded'; backend: string }
  | { id: number; type: 'segment'; left: ArrayBuffer; right: ArrayBuffer }
  | { id: number; type: 'error'; message: string };

const MODEL_CACHE_NAME = 'mixbuddy-demucs-model-v1';

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerReply, transfer?: Transferable[]): void;
};
let processor: DemucsProcessor | null = null;
let processorBackend = 'WASM CPU';

async function loadModelBuffer(
  modelUrl: string,
  onProgress: (loaded: number, total: number, message?: string) => void,
): Promise<ArrayBuffer> {
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(modelUrl);
      if (cached) {
        onProgress(0, 0, 'Using cached AI model…');
        return await cached.arrayBuffer();
      }
    } catch {
      // Cache lookup can fail in restricted environments; fall back to network.
    }
  }

  const response = await fetch(modelUrl);
  if (!response.ok) throw new Error(`Could not download the AI model (${response.status}).`);

  const total = Number(response.headers.get('Content-Length') || 0);
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    onProgress(total || buffer.byteLength, total || buffer.byteLength);
    try {
      if (typeof caches !== 'undefined') {
        const cache = await caches.open(MODEL_CACHE_NAME);
        await cache.put(modelUrl, new Response(buffer.slice(0), {
          headers: { 'Content-Type': 'application/octet-stream' },
        }));
      }
    } catch {
      // Caching is best-effort.
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.length;
      onProgress(loaded, total);
    }
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  try {
    if (typeof caches !== 'undefined') {
      const cache = await caches.open(MODEL_CACHE_NAME);
      await cache.put(modelUrl, new Response(combined.slice(0), {
        headers: { 'Content-Type': 'application/octet-stream' },
      }));
    }
  } catch {
    // Caching is best-effort; separation can still continue.
  }

  return combined.buffer;
}

worker.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  const reply = (message: WorkerReply, transfer: Transferable[] = []) => worker.postMessage(message, transfer);

  try {
    if (request.type === 'load') {
      if (processor) {
        reply({ id: request.id, type: 'loaded', backend: processorBackend });
        return;
      }
      // GitHub Pages does not set COOP/COEP headers. Single-threaded WASM
      // remains portable there; ONNX Runtime can prefer WebGPU when available.
      ort.env.wasm.numThreads = 1;
      const gpuNavigator = navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } };
      let hasWebGpu = false;
      try {
        hasWebGpu = Boolean(await gpuNavigator.gpu?.requestAdapter());
      } catch {
        hasWebGpu = false;
      }
      const nextProcessor = new DemucsProcessor({
        ort,
        sessionOptions: {
          executionProviders: hasWebGpu ? ['webgpu', 'wasm'] : ['wasm'],
          graphOptimizationLevel: 'basic',
          enableCpuMemArena: false,
          enableMemPattern: false,
        },
      });
      const modelBuffer = await loadModelBuffer(request.modelUrl, (loaded, total, message) => {
        reply({ id: request.id, type: 'progress', loaded, total, message });
      });
      reply({ id: request.id, type: 'progress', loaded: 0, total: 0, message: 'Initializing AI model…' });
      await nextProcessor.loadModel(modelBuffer);
      processor = nextProcessor;
      processorBackend = hasWebGpu ? 'WebGPU preferred, WASM fallback' : 'WASM CPU';
      reply({
        id: request.id,
        type: 'loaded',
        backend: processorBackend,
      });
      return;
    }

    if (!processor) throw new Error('The vocal-separation model is not loaded.');
    const left = new Float32Array(request.left);
    const right = new Float32Array(request.right);
    const stems = await processor.separate(left, right);
    const outputLeft = new Float32Array(left.length);
    const outputRight = new Float32Array(right.length);
    for (let i = 0; i < left.length; i++) {
      if (request.output === 'vocals') {
        outputLeft[i] = stems.vocals.left[i];
        outputRight[i] = stems.vocals.right[i];
      } else {
        outputLeft[i] = stems.drums.left[i] + stems.bass.left[i] + stems.other.left[i];
        outputRight[i] = stems.drums.right[i] + stems.bass.right[i] + stems.other.right[i];
      }
    }
    reply({
      id: request.id,
      type: 'segment',
      left: outputLeft.buffer,
      right: outputRight.buffer,
    }, [outputLeft.buffer, outputRight.buffer]);
  } catch (error) {
    reply({
      id: request.id,
      type: 'error',
      message: error instanceof Error ? error.message : 'Vocal separation failed.',
    });
  }
};
