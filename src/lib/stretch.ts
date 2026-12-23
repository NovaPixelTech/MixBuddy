export type StretchedAudio = {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
};

/** Runs WSOLA time-stretch in a Web Worker so the UI never freezes. */
export async function stretchChannels(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  alpha: number,
): Promise<StretchedAudio> {
  if (Math.abs(alpha - 1) < 0.002) return { left, right, sampleRate };

  const worker = new Worker(new URL('./stretch.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<StretchedAudio>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<StretchedAudio & { error?: string }>) => {
        if (e.data.error) reject(new Error(e.data.error));
        else resolve({ left: e.data.left, right: e.data.right, sampleRate: e.data.sampleRate });
      };
      worker.onerror = (e) => reject(new Error(e.message || 'Stretch worker failed'));
      const l = left.slice();
      const r = right.slice();
      worker.postMessage({ left: l, right: r, sampleRate, alpha }, [l.buffer, r.buffer]);
    });
  } finally {
    worker.terminate();
  }
}

export async function stretchBuffer(buffer: AudioBuffer, alpha: number): Promise<AudioBuffer> {
  if (Math.abs(alpha - 1) < 0.002) return buffer;
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  const res = await stretchChannels(left, right, buffer.sampleRate, alpha);
  const out = new AudioBuffer({
    length: res.left.length,
    numberOfChannels: 2,
    sampleRate: res.sampleRate,
  });
  out.copyToChannel(new Float32Array(res.left), 0);
  out.copyToChannel(new Float32Array(res.right), 1);
  return out;
}
