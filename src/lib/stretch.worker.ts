/// <reference lib="webworker" />
/**
 * WSOLA (Waveform Similarity Overlap-Add) pitch-preserving time stretch.
 * Changes tempo by `alpha` without changing pitch, so key transposition via
 * playbackRate and beat matching can be controlled independently.
 */

type StretchRequest = {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  alpha: number;
};

self.onmessage = (e: MessageEvent<StretchRequest>) => {
  const { left, right, sampleRate, alpha } = e.data;
  try {
    const { left: outL, right: outR } = wsolaStereo(left, right, alpha);
    (self as unknown as Worker).postMessage(
      { left: outL, right: outR, sampleRate },
      [outL.buffer, outR.buffer],
    );
  } catch (err) {
    (self as unknown as Worker).postMessage({ error: String(err) });
  }
};

function wsolaStereo(left: Float32Array, right: Float32Array, alpha: number) {
  const n = left.length;
  const frame = 2048;
  const hs = 512;
  const ha = hs * alpha;
  const maxOut = Math.ceil(n / alpha + frame + hs);
  const outL = new Float32Array(maxOut);
  const outR = new Float32Array(maxOut);
  const norm = new Float32Array(maxOut);
  const win = new Float32Array(frame);
  for (let i = 0; i < frame; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1));

  const dec = 4;
  const dn = Math.floor(n / dec);
  const dMono = new Float32Array(dn);
  for (let i = 0; i < dn; i++) dMono[i] = (left[i * dec] + right[i * dec]) * 0.5;

  const tailLen = Math.floor(hs / dec);
  const searchRange = Math.floor(hs / 2);
  const searchStep = 8;
  let prevPos = 0;
  let k = 0;

  for (;;) {
    const outPos = Math.floor(k * hs);
    const expected = k * ha;
    let pos = Math.max(0, Math.min(n - frame, Math.round(expected)));

    if (k > 0) {
      const prevTailStart = Math.floor((prevPos + frame - hs) / dec);
      let bestDelta = 0;
      let bestScore = -Infinity;
      for (let d = -searchRange; d <= searchRange; d += searchStep) {
        const cand = Math.round(expected) + d;
        const candTailStart = Math.floor((cand + frame - hs) / dec);
        if (cand < 0 || cand + frame > n || candTailStart < 0 || candTailStart + tailLen > dn) continue;
        if (prevTailStart + tailLen > dn) continue;
        let dot = 0, a = 0, b = 0;
        for (let j = 0; j < tailLen; j += 2) {
          const x = dMono[prevTailStart + j];
          const y = dMono[candTailStart + j];
          dot += x * y;
          a += x * x;
          b += y * y;
        }
        const score = dot / Math.sqrt(a * b + 1e-12);
        if (score > bestScore) { bestScore = score; bestDelta = d; }
      }
      pos = Math.max(0, Math.min(n - frame, Math.round(expected + bestDelta)));
    }

    for (let j = 0; j < frame; j++) {
      const w = win[j];
      const idx = outPos + j;
      if (idx >= maxOut) break;
      outL[idx] += left[pos + j] * w;
      outR[idx] += right[pos + j] * w;
      norm[idx] += w;
    }

    prevPos = pos;
    k++;
    if (pos + frame >= n - 1) break;
  }

  const outLen = Math.min(maxOut, Math.floor(k * hs + frame));
  const finalL = new Float32Array(outLen);
  const finalR = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const g = norm[i] > 1e-5 ? 1 / norm[i] : 0;
    finalL[i] = Math.max(-1, Math.min(1, outL[i] * g));
    finalR[i] = Math.max(-1, Math.min(1, outR[i] * g));
  }
  return { left: finalL, right: finalR };
}
