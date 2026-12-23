export type BeatMap = {
  bpm: number;
  phase: number; // seconds of the first beat from track start
  beatTimes: number[]; // seconds of every detected beat
  energyCurve: number[]; // ~64 normalized energy buckets (0..1)
  dropAt: number; // seconds of the strongest energy rise
  introEnd: number; // seconds where the track reaches full energy
  outroStart: number; // seconds where energy starts to fall
};

export type TrackAnalysis = {
  bpm: number;
  energy: number; // 0-1
  brightness: number; // 0-1
  duration: number;
  mood: string;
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

export type TransitionPart = {
  kind: 'intro' | 'crossfade' | 'outro';
  fromTrackId?: string;
  toTrackId?: string;
  startAt: number;
  duration: number;
  beats: number;
};

export type MixPlanItem = {
  trackId: string;
  role: 'intro' | 'main' | 'outro';
  startAt: number; // seconds in mix
  inAt: number; // seconds into source track
  outAt: number; // seconds into source track
  playbackRate: number; // tempo match (beatmatching)
  effectiveBpm: number;
  fadeIn: number; // mix seconds
  fadeOut: number; // mix seconds
  filterIn: boolean; // low-pass opening / high-pass cut
  filterOut: boolean;
};

export type MixPlan = {
  items: MixPlanItem[];
  parts: TransitionPart[];
  totalDuration: number;
  avgBpm: number;
  energyCurve: number[];
};

export type MixSettings = {
  style: 'club' | 'smooth' | 'energetic';
  targetMinutes: number;
  introSeconds: number;
  outroSeconds: number;
};
