import type { MusicalKey } from './lib/key';

export type BeatMap = {
  bpm: number;
  phase: number; // seconds of the first beat from track start
  beatTimes: number[];
  energyCurve: number[]; // 64 normalized energy buckets
  lowCurve: number[];
  highCurve: number[];
  dropAt: number;
  introEnd: number;
  outroStart: number;
};

export type TrackAnalysis = {
  bpm: number;
  energy: number;
  brightness: number;
  duration: number;
  mood: string;
  key: MusicalKey;
  bands: { low: number; mid: number; high: number };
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
};

export type MixStyle = 'club' | 'progressive' | 'harmonic' | 'peak' | 'smooth';
/** compatible = Camelot-wheel harmonic ordering with no pitch artefacts;
 *  off = energy/BPM arc only. Key transposition is intentionally not used
 *  because WSOLA time-stretch artefacts badly degrade audio quality. */
export type KeyMode = 'compatible' | 'off';
export type TransitionLength = 'short' | 'classic' | 'extended';

export type MixSettings = {
  style: MixStyle;
  keyMode: KeyMode;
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
  inAt: number; // seconds into the prepared (stretched) buffer
  rate: number; // playbackRate (tempo/pitch lock)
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

export type MixEventKind = 'intro' | 'layer-in' | 'layer-out' | 'bass-swap' | 'peak' | 'breakdown' | 'outro';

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
  targetBpm: number;
  targetKey: MusicalKey | null;
  keyShifts: Record<string, number>; // semitones applied per track
  stretchAlphas: Record<string, number>;
  energyCurve: number[];
  maxSimultaneous: number;
  transitionBeats: number;
  layerCount: number;
};
