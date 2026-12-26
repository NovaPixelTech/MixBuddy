import { DemucsProcessor } from 'demucs-web';

type VocalStemMode = 'instrumental' | 'vocals';

type WorkerRequest =
  | { id: number; type: 'load'; modelUrl: string }
  | { id: number; type: 'segment'; left: ArrayBuffer; right: ArrayBuffer; output: VocalStemMode }
  | { id: number; type: 'segment-stems'; left: ArrayBuffer; right: ArrayBuffer };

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

const MODEL_CACHE_NAME = 'mixbuddy-demucs-model-v1';
const MODEL_FILE_NAME = 'htdemucs_embedded.onnx';
const MODEL_EXPECTED_BYTES = 180534758; // pinned Hugging Face revision
const OPFS_READ_CHUNK_BYTES = 8 * 1024 * 1024;

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerReply, transfer?: Transferable[]): void;
};
let processor: DemucsProcessor | null = null;
let processorBackend = 'WASM CPU';

type OpfsSyncAccessHandle = {
  write(data: Uint8Array, options?: { at?: number }): number;
  flush(): void;
  truncate(size: number): void;
  close(): void;
};

type OpfsWriter = {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

type OpfsStorage = {
  readCached(): Promise<ArrayBuffer | null>;
  createWriter(): Promise<OpfsWriter | null>;
};

async function getOpfsStorage(): Promise<OpfsStorage | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(MODEL_FILE_NAME, { create: true });
    return {
      async readCached() {
        const file = await handle.getFile();
        if (file.size !== MODEL_EXPECTED_BYTES) return null;
        const buffer = new ArrayBuffer(file.size);
        const target = new Uint8Array(buffer);
        for (let offset = 0; offset < file.size; offset += OPFS_READ_CHUNK_BYTES) {
          const slice = await file.slice(offset, Math.min(offset + OPFS_READ_CHUNK_BYTES, file.size)).arrayBuffer();
          target.set(new Uint8Array(slice), offset);
        }
        return buffer;
      },
      async createWriter() {
        // Safari 26+ and Chromium support createWritable(); older Safari
        // versions in a dedicated worker support createSyncAccessHandle().
        if (typeof handle.createWritable === 'function') {
          try {
            const writable = await handle.createWritable();
            return {
              write: async (chunk: Uint8Array) => {
                await writable.write(new Uint8Array(chunk));
              },
              close: () => writable.close(),
              abort: () => writable.abort(),
            };
          } catch {
            // Fall through to the synchronous access handle.
          }
        }
        try {
          const syncCapable = handle as FileSystemFileHandle & {
            createSyncAccessHandle?: () => Promise<OpfsSyncAccessHandle>;
          };
          if (!syncCapable.createSyncAccessHandle) return null;
          const sync = await syncCapable.createSyncAccessHandle();
          let offset = 0;
          let closed = false;
          return {
            write: async (chunk: Uint8Array) => {
              const bytes = new Uint8Array(chunk);
              let written = 0;
              while (written < bytes.length) {
                const count = sync.write(bytes.subarray(written), { at: offset });
                if (count <= 0) throw new Error('OPFS model write stalled.');
                written += count;
                offset += count;
              }
            },
            close: async () => {
              if (closed) return;
              sync.flush();
              sync.close();
              closed = true;
            },
            abort: async () => {
              if (closed) return;
              sync.truncate(0);
              sync.close();
              closed = true;
            },
          };
        } catch {
          return null;
        }
      },
    };
  } catch {
    return null;
  }
}

async function loadModelBuffer(
  modelUrl: string,
  onProgress: (loaded: number, total: number, message?: string) => void,
): Promise<ArrayBuffer> {
  const opfs = await getOpfsStorage();
  if (opfs) {
    try {
      const cached = await opfs.readCached();
      if (cached) {
        onProgress(0, 0, 'Loading cached AI model…');
        return cached;
      }
    } catch {
      // Partial or unreadable cache; download again.
    }
  }

  // Reuse a model cached by an earlier version of MixBuddy, migrates it to
  // OPFS in chunks, and avoids keeping two copies in browser storage.
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(modelUrl);
      if (cached) {
        onProgress(0, 0, 'Loading cached AI model…');
        const buffer = await cached.arrayBuffer();
        if (buffer.byteLength === MODEL_EXPECTED_BYTES) {
          const writer = opfs ? await opfs.createWriter() : null;
          let migrated = false;
          if (writer) {
            try {
              for (let offset = 0; offset < buffer.byteLength; offset += OPFS_READ_CHUNK_BYTES) {
                const length = Math.min(OPFS_READ_CHUNK_BYTES, buffer.byteLength - offset);
                await writer.write(new Uint8Array(buffer, offset, length));
              }
              await writer.close();
              migrated = true;
            } catch {
              await writer.abort().catch(() => undefined);
            }
          }
          if (migrated) await cache.delete(modelUrl).catch(() => undefined);
          return buffer;
        }
      }
    } catch {
      // Cache lookup can fail in restricted environments; fall back to network.
    }
  }

  const response = await fetch(modelUrl);
  if (!response.ok) throw new Error(`Could not download the AI model (${response.status}).`);
  const total = Number(response.headers.get('Content-Length') || 0);
  const writer = opfs ? await opfs.createWriter() : null;

  try {
    if (!response.body) {
      const buffer = await response.arrayBuffer();
      onProgress(buffer.byteLength, buffer.byteLength);
      if (writer) await writer.write(new Uint8Array(buffer));
      return buffer;
    }

    const reader = response.body.getReader();
    let combined: Uint8Array | null = total === MODEL_EXPECTED_BYTES ? new Uint8Array(total) : null;
    const chunks: Uint8Array[] = [];
    let loaded = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        if (writer) await writer.write(value);
        if (combined && loaded + value.length <= combined.length) combined.set(value, loaded);
        else {
          if (combined) {
            chunks.push(combined.subarray(0, loaded));
            combined = null;
          }
          chunks.push(value);
        }
        loaded += value.length;
        onProgress(loaded, total);
      }
    }

    if (!combined) {
      combined = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }
    }
    if (writer) await writer.close();

    // Cache Storage fallback for browsers without OPFS write support.
    if (!writer && typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(MODEL_CACHE_NAME);
        await cache.put(modelUrl, new Response(combined.slice(0), {
          headers: { 'Content-Type': 'application/octet-stream' },
        }));
      } catch {
        // Caching is best-effort; separation can still continue.
      }
    }

    return combined.buffer as ArrayBuffer;
  } catch (error) {
    if (writer) await writer.abort().catch(() => undefined);
    throw error;
  }
}

function isWebKitBrowser(): boolean {
  const ua = navigator.userAgent || '';
  // Every iOS browser uses WebKit; macOS Safari is also WebKit.
  return /iPhone|iPad|iPod/i.test(ua)
    || (/Safari/i.test(ua) && !/Chrome|Chromium|Edg|Android|Firefox/i.test(ua));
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
      // WebKit's WASM JIT has a known runaway memory regression with ORT's
      // JSEP/asyncify builds, which silently kills iOS tabs. Use the plain
      // WASM-only build on WebKit and reserve WebGPU for non-WebKit browsers.
      const webkit = isWebKitBrowser();
      const ort = webkit ? await import('onnxruntime-web/wasm') : await import('onnxruntime-web');
      // GitHub Pages does not set COOP/COEP headers, so keep WASM single-threaded.
      ort.env.wasm.numThreads = 1;
      const gpuNavigator = navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } };
      let hasWebGpu = false;
      if (!webkit) {
        try {
          hasWebGpu = Boolean(await gpuNavigator.gpu?.requestAdapter());
        } catch {
          hasWebGpu = false;
        }
      }
      const nextProcessor = new DemucsProcessor({
        ort,
        sessionOptions: {
          executionProviders: hasWebGpu ? ['webgpu', 'wasm'] : ['wasm'],
          graphOptimizationLevel: webkit || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')
            ? 'disabled'
            : 'basic',
          enableCpuMemArena: false,
          enableMemPattern: false,
          intraOpNumThreads: 1,
          interOpNumThreads: 1,
        },
      });
      let modelBuffer: ArrayBuffer | undefined = await loadModelBuffer(request.modelUrl, (loaded, total, message) => {
        reply({ id: request.id, type: 'progress', loaded, total, message });
      });
      reply({ id: request.id, type: 'progress', loaded: 0, total: 0, message: 'Initializing AI model…' });
      await nextProcessor.loadModel(modelBuffer);
      modelBuffer = undefined;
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

    if (request.type === 'segment-stems') {
      const asArrayBuffer = (value: ArrayBufferLike): ArrayBuffer => value as ArrayBuffer;
      const buffers = [
        asArrayBuffer(stems.vocals.left.buffer), asArrayBuffer(stems.vocals.right.buffer),
        asArrayBuffer(stems.drums.left.buffer), asArrayBuffer(stems.drums.right.buffer),
        asArrayBuffer(stems.bass.left.buffer), asArrayBuffer(stems.bass.right.buffer),
        asArrayBuffer(stems.other.left.buffer), asArrayBuffer(stems.other.right.buffer),
      ];
      reply({
        id: request.id,
        type: 'stems',
        vocalsLeft: asArrayBuffer(stems.vocals.left.buffer),
        vocalsRight: asArrayBuffer(stems.vocals.right.buffer),
        drumsLeft: asArrayBuffer(stems.drums.left.buffer),
        drumsRight: asArrayBuffer(stems.drums.right.buffer),
        bassLeft: asArrayBuffer(stems.bass.left.buffer),
        bassRight: asArrayBuffer(stems.bass.right.buffer),
        otherLeft: asArrayBuffer(stems.other.left.buffer),
        otherRight: asArrayBuffer(stems.other.right.buffer),
      }, buffers);
      return;
    }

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
