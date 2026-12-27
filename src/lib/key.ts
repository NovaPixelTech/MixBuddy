/**
 * Musical key (chroma) detection and harmonic compatibility helpers.
 * Uses a Krumhansl-Schmuckler style correlation against major/minor profiles.
 */

export type MusicalKey = {
  root: number; // 0 = C ... 11 = B
  mode: 'major' | 'minor';
  name: string;
  camelot: string;
  confidence: number; // 0..1
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];

export const ALL_KEYS: MusicalKey[] = Array.from({ length: 24 }, (_, i) => {
  const mode = i < 12 ? 'major' : 'minor';
  const root = i % 12;
  return {
    root,
    mode,
    name: `${NOTE_NAMES[root]} ${mode}`,
    camelot: mode === 'major' ? CAMELOT_MAJOR[root] : CAMELOT_MINOR[root],
    confidence: 0,
  };
});

export function keyName(root: number, mode: 'major' | 'minor'): string {
  return `${NOTE_NAMES[((root % 12) + 12) % 12]} ${mode}`;
}

export function camelotFor(root: number, mode: 'major' | 'minor'): string {
  const r = ((root % 12) + 12) % 12;
  return mode === 'major' ? CAMELOT_MAJOR[r] : CAMELOT_MINOR[r];
}

/** Standard harmonic-mixing compatibility: same key, relative key, or a
 * neighboring Camelot number on the same major/minor ring. No transposition. */
export function areKeysCompatible(a: MusicalKey, b: MusicalKey): boolean {
  if (a.root === b.root && a.mode === b.mode) return true;
  const aNumber = Number.parseInt(a.camelot, 10);
  const bNumber = Number.parseInt(b.camelot, 10);
  const aRing = a.camelot.slice(-1);
  const bRing = b.camelot.slice(-1);
  if (aNumber === bNumber && aRing !== bRing) return true;
  const distance = Math.abs(aNumber - bNumber);
  return aRing === bRing && (distance === 1 || distance === 11);
}

/** Pick the largest compatible key group. Low-confidence detections remain
 * tentative candidates so matching labels are not silently discarded. */
export function suggestCompatibleKeyGroup(
  candidates: Array<{ id: string; key: MusicalKey }>,
): Set<string> {
  const keyedTracks = candidates;
  const uniqueKeys = [...new Map(keyedTracks.map(({ key }) => [
    `${key.root}-${key.mode}`,
    key,
  ] as const)).values()];
  if (!uniqueKeys.length) return new Set();

  let bestIds = new Set<string>();
  let bestConfidence = -1;
  for (let i = 0; i < uniqueKeys.length; i++) {
    for (let j = i; j < uniqueKeys.length; j++) {
      if (!areKeysCompatible(uniqueKeys[i], uniqueKeys[j])) continue;
      const selectedKeys = new Set([
        `${uniqueKeys[i].root}-${uniqueKeys[i].mode}`,
        `${uniqueKeys[j].root}-${uniqueKeys[j].mode}`,
      ]);
      const selected = keyedTracks.filter(({ key }) =>
        selectedKeys.has(`${key.root}-${key.mode}`),
      );
      const confidence = selected.reduce((sum, item) => sum + item.key.confidence, 0) / selected.length;
      if (selected.length > bestIds.size || (selected.length === bestIds.size && confidence > bestConfidence)) {
        bestIds = new Set(selected.map(({ id }) => id));
        bestConfidence = confidence;
      }
    }
  }
  return bestIds;
}

/**
 * Detect key from a mono PCM signal, and optionally collect band energies
 * (low/mid/high) aligned with `buckets` energy buckets.
 */
export function detectKeyAndBands(
  mono: Float32Array,
  sampleRate: number,
  buckets = 64,
): {
  key: MusicalKey;
  bands: { low: number; mid: number; high: number };
  bandCurve: { low: number[]; mid: number[]; high: number[] };
  chromaCurve: number[][];
} {
  const step = Math.max(1, Math.round(sampleRate / 22050));
  const effRate = sampleRate / step;
  const n = Math.floor(mono.length / step);
  const down = new Float32Array(n);
  for (let i = 0, j = 0; i < mono.length; i += step, j++) down[j] = mono[i];

  const frameSize = 1024;
  const hop = 512;
  const hann = new Float32Array(frameSize);
  for (let i = 0; i < frameSize; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1));

  const chroma = new Float64Array(12);
  const chromaCurve = Array.from({ length: buckets }, () => new Float64Array(12));
  const low = new Float64Array(buckets);
  const mid = new Float64Array(buckets);
  const high = new Float64Array(buckets);
  const bucketCounts = new Float64Array(buckets);

  const maxFrames = Math.floor((n - frameSize) / hop);
  if (maxFrames <= 0) {
    return {
      key: ALL_KEYS[0],
      bands: { low: 0.33, mid: 0.34, high: 0.33 },
      bandCurve: { low: Array(buckets).fill(0.5), mid: Array(buckets).fill(0.5), high: Array(buckets).fill(0.5) },
      chromaCurve: Array.from({ length: buckets }, () => Array(12).fill(1 / 12)),
    };
  }
  const targetFrames = Math.min(maxFrames, 220);
  const frameStride = Math.max(1, Math.floor(maxFrames / Math.max(1, targetFrames)));

  const re = new Float64Array(frameSize);
  const im = new Float64Array(frameSize);

  for (let f = 0; f < maxFrames; f += frameStride) {
    const start = f * hop;
    for (let i = 0; i < frameSize; i++) re[i] = down[start + i] * hann[i];
    im.fill(0);
    fft(re, im);

    const bucket = Math.min(buckets - 1, Math.floor((start / n) * buckets));
    bucketCounts[bucket]++;
    let bLow = 0, bMid = 0, bHigh = 0;

    const binHz = effRate / frameSize;
    for (let k = 1; k < frameSize / 2; k++) {
      const mag2 = re[k] * re[k] + im[k] * im[k];
      const hz = k * binHz;
      if (hz < 20 || hz > 10000) continue;
      if (hz < 250) bLow += mag2;
      else if (hz < 2000) bMid += mag2;
      else bHigh += mag2;

      if (hz >= 65 && hz <= 2200) {
        const midi = 69 + 12 * Math.log2(hz / 440);
        const pc = ((Math.round(midi) % 12) + 12) % 12;
        chroma[pc] += mag2;
        chromaCurve[bucket][pc] += mag2;
      }
    }
    low[bucket] += bLow;
    mid[bucket] += bMid;
    high[bucket] += bHigh;
  }

  const mean = chroma.reduce((a, b) => a + b, 0) / 12;
  let bestScore = -Infinity;
  let secondScore = -Infinity;
  let best: MusicalKey = ALL_KEYS[0];

  for (const candidate of ALL_KEYS) {
    const profile = candidate.mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
    const pMean = profile.reduce((x, y) => x + y, 0) / 12;
    let num = 0, da = 0, db = 0;
    for (let pc = 0; pc < 12; pc++) {
      const a = chroma[(pc + candidate.root) % 12] - mean;
      const b = profile[pc] - pMean;
      num += a * b;
      da += a * a;
      db += b * b;
    }
    const corr = num / Math.sqrt(da * db + 1e-12);
    if (corr > bestScore) {
      secondScore = bestScore;
      bestScore = corr;
      best = { ...candidate, confidence: 0 };
    } else if (corr > secondScore) {
      secondScore = corr;
    }
  }
  const confidence = Math.max(0, Math.min(1, (bestScore - Math.max(0, secondScore)) / (Math.abs(bestScore) + 0.001)));
  best.confidence = Math.round(confidence * 100) / 100;

  const norm = (a: Float64Array) => {
    const total = a.reduce((x, y) => x + y, 0) || 1;
    return Array.from(a, (v, i) => Math.min(1, (v / Math.max(1e-9, bucketCounts[i] || 1)) / (total / buckets) * 0.5));
  };
  const lowCurve = norm(low);
  const midCurve = norm(mid);
  const highCurve = norm(high);
  const normalisedChromaCurve = chromaCurve.map((row) => {
    const total = row.reduce((sum, value) => sum + value, 0);
    return total > 1e-12 ? Array.from(row, (value) => value / total) : Array(12).fill(1 / 12);
  });
  const avg = (arr: number[]) => arr.reduce((x, y) => x + y, 0) / (arr.length || 1);
  const l = avg(lowCurve), m = avg(midCurve), h = avg(highCurve);
  const sum = l + m + h || 1;

  return {
    key: best,
    bands: { low: l / sum, mid: m / sum, high: h / sum },
    bandCurve: { low: lowCurve, mid: midCurve, high: highCurve },
    chromaCurve: normalisedChromaCurve,
  };
}

/** In-place iterative radix-2 FFT (real input in re, imaginary in im). */
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1, curIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const uRe = re[i + j], uIm = im[i + j];
        const vRe = re[i + j + len / 2] * curRe - im[i + j + len / 2] * curIm;
        const vIm = re[i + j + len / 2] * curIm + im[i + j + len / 2] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe;
        im[i + j + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}
