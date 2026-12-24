import * as ort from 'onnxruntime-web';
import { DemucsProcessor } from 'demucs-web';

type WorkerRequest =
  | { id: number; type: 'load'; modelUrl: string }
  | { id: number; type: 'segment'; left: ArrayBuffer; right: ArrayBuffer };

type WorkerReply =
  | { id: number; type: 'progress'; loaded: number; total: number }
  | { id: number; type: 'loaded'; backend: string }
  | { id: number; type: 'segment'; left: ArrayBuffer; right: ArrayBuffer }
  | { id: number; type: 'error'; message: string };

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerReply, transfer?: Transferable[]): void;
};
let processor: DemucsProcessor | null = null;
let processorBackend = 'WASM CPU';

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
        onDownloadProgress: (loaded, total) => reply({
          id: request.id,
          type: 'progress',
          loaded,
          total,
        }),
      });
      await nextProcessor.loadModel(request.modelUrl);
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
    const instrumentalLeft = new Float32Array(left.length);
    const instrumentalRight = new Float32Array(right.length);
    for (let i = 0; i < left.length; i++) {
      instrumentalLeft[i] = stems.drums.left[i] + stems.bass.left[i] + stems.other.left[i];
      instrumentalRight[i] = stems.drums.right[i] + stems.bass.right[i] + stems.other.right[i];
    }
    reply({
      id: request.id,
      type: 'segment',
      left: instrumentalLeft.buffer,
      right: instrumentalRight.buffer,
    }, [instrumentalLeft.buffer, instrumentalRight.buffer]);
  } catch (error) {
    reply({
      id: request.id,
      type: 'error',
      message: error instanceof Error ? error.message : 'Vocal separation failed.',
    });
  }
};
