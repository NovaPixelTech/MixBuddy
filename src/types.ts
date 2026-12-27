import type { MusicalKey } from './lib/key';

export type BeatMap = {
  bpm: number;
  phase: number; // seconds of the first beat from track start
  confidence: number; // estimated beat-grid confidence, 0..1
  beatTimes: number[];
  energyCurve: number[]; // 64 normalized energy buckets
  lowCurve: number[];
  highCurve: number[];
  dropAt: number;
  introEnd: number;
  outroStart: number;
};

export type StemPair = {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
};

export type TrackStems = {
  vocals: StemPair;
  drums: StemPair;
  bass: StemPair;
  other: StemPair;
};

export type TrackSection = {
  start: number;
  end: number;
  label: string;
};

export type TrackAnalysis = {
  bpm: number;
  energy: number;
  brightness: number;
  duration: number;
  mood: string;
  key: MusicalKey;
  bands: { low: number; mid: number; high: number };
  /** 64 coarse, normalised chroma vectors for phrase-level harmonic matching. */
  chromaCurve?: number[][];
  beatMap: BeatMap;
};

export type Track = {
  id: string;
  file: File;
  name: string;
  size: number;
  buffer?: AudioBuffer;
  analysis?: TrackAnalysis;
  status: 'pending' | 'decoding' | 'analyzing' | 'ready' | 'error';
  error?: string;
  artHue: number;
  /** Optional local HTDemucs stems prepared by the mashup studio. */
  stems?: TrackStems;
  /** Optional local LinkSeg functional sections prepared by the mashup studio. */
  sections?: TrackSection[];
};

export type MixStyle = 'club' | 'progressive' | 'peak' | 'smooth';
export type TransitionLength = 4 | 8 | 16 | 32 | 64 | 128;

export type MixSettings = {
  style: MixStyle;
  transition: TransitionLength;
  targetMinutes: number;
  introSeconds: number;
  outroSeconds: number;
};

export type EqBand = 'full' | 'bass' | 'mid' | 'high';

/** One continuous deck run on the global beat grid. Only two decks ever
 *  overlap, and only for the duration of a phrase-aligned EQ transition. */
export type MixLayer = {
  id: string;
  trackId: string;
  startAt: number;
  endAt: number;
  inAt: number; // seconds into the original source buffer
  rate: number; // playbackRate (tempo/pitch lock)
  looped: boolean;
  loopEnd?: number; // source-buffer time; loop start is inAt
  band: EqBand;
  gain: number; // loudness-normalised deck gain
  fadeIn: number;
  fadeOut: number;
  introSweep: boolean;
  outroSweep: boolean;
  bassSwapIn: boolean;
  bassSwapOut: boolean;
  /** Mix time where the incoming deck takes over the bass from the outgoing deck. */
  bassSwapAt?: number;
};

export type MixEventKind = 'intro' | 'layer-in' | 'layer-out' | 'bass-swap' | 'loop' | 'peak' | 'breakdown' | 'outro';

export type MixEvent = {
  kind: MixEventKind;
  at: number;
  label: string;
  detail: string;
  trackIds: string[];
  activeCount: number;
  section: number;
};

export type MixPlan = {
  layers: MixLayer[];
  events: MixEvent[];
  totalDuration: number;
  targetDuration: number;
  targetBpm: number;
  beatLockErrorPercent: number;
  excludedTrackIds: string[];
  transitionExcludedTrackIds: string[];
  energyCurve: number[];
  maxSimultaneous: number;
  transitionBeats: number;
  layerCount: number;
};
