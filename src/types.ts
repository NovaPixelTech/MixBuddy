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
export type KeyMode = 'auto' | 'first' | 'off';
export type LayerDensity = 'light' | 'balanced' | 'full';

export type MixSettings = {
  style: MixStyle;
  keyMode: KeyMode;
  density: LayerDensity;
  targetMinutes: number;
  introSeconds: number;
  outroSeconds: number;
};

export type EqBand = 'full' | 'bass' | 'mid' | 'high';

export type MixLayer = {
  id: string;
  trackId: string;
  startAt: number; // mix seconds
  endAt: number; // mix seconds
  inAt: number; // seconds into the prepared (stretched) track
  rate: number; // playbackRate = pitch transposition factor
  band: EqBand;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  introSweep: boolean;
  outroSweep: boolean;
  bassSwapIn: boolean;
  bassSwapOut: boolean;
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
