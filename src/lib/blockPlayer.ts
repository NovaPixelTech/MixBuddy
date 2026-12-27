import { audioBufferToMp3 } from './audio';
import {
  layoutDecks,
  scheduleClipEnvelope,
  type MashupDeck,
  type ScheduledClip,
} from './sectionBlocks';

/** Plays whole LinkSeg section blocks from every deck's original AudioBuffers
 *  in real time — no offline render wait, no stem separation, no pitch or tempo
 *  change. Individual block levels, curves and joins are applied as scheduled. */
export class SectionBlockPlayer {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private nodes: Array<{ source: AudioBufferSourceNode; gain: GainNode }> = [];
  private previewSource: { source: AudioBufferSourceNode; gain: GainNode } | null = null;
  private endTimer: number | null = null;
  private totalDuration = 0;
  private playing = false;
  private startCtxTime = 0;
  private startTimeline = 0;
  private volume = 0.95;

  private readonly onEnded?: () => void;

  constructor(onEnded?: () => void) {
    this.onEnded = onEnded;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const ctx = new AudioContext();
      const master = ctx.createGain();
      master.gain.value = this.volume;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 10;
      limiter.ratio.value = 4;
      limiter.attack.value = 0.005;
      limiter.release.value = 0.12;
      master.connect(limiter);
      limiter.connect(ctx.destination);
      this.ctx = ctx;
      this.master = master;
    }
    return this.ctx;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get duration(): number {
    return this.totalDuration;
  }

  get currentTime(): number {
    if (!this.playing || !this.ctx) return this.startTimeline;
    return Math.min(this.totalDuration, this.startTimeline + Math.max(0, this.ctx.currentTime - this.startCtxTime));
  }

  private scheduleClip(
    ctx: BaseAudioContext,
    destination: AudioNode,
    clip: ScheduledClip,
    buffer: AudioBuffer,
    when: number,
    begin: number,
  ): void {
    const sourceOffset = clip.entry.block.start + (begin - clip.startAt);
    const audibleDuration = Math.min(clip.endAt - begin, buffer.duration - sourceOffset);
    if (audibleDuration <= 0.01) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    source.connect(gain);
    gain.connect(destination);
    scheduleClipEnvelope(gain.gain, when, clip, begin);
    source.start(when, sourceOffset, audibleDuration);
    this.nodes.push({ source, gain });
  }

  /** Schedules all decks from `fromTimeline` seconds into the arrangement. */
  play(
    decks: MashupDeck[],
    buffersById: Map<string, AudioBuffer>,
    fromTimeline = 0,
  ): boolean {
    this.stopSources();
    const layout = layoutDecks(decks);
    this.totalDuration = layout.totalDuration;
    if (!layout.clips.length || this.totalDuration <= 0) {
      this.startTimeline = 0;
      return false;
    }

    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') void ctx.resume();
    const playFrom = Math.max(0, Math.min(fromTimeline, Math.max(0, this.totalDuration - 0.02)));
    const startCtx = ctx.currentTime + 0.025;
    const master = this.master!;

    for (const clip of layout.clips) {
      if (clip.endAt <= playFrom) continue;
      const buffer = buffersById.get(clip.entry.block.trackId);
      if (!buffer) continue;
      const begin = Math.max(clip.startAt, playFrom);
      const when = startCtx + (begin - playFrom);
      this.scheduleClip(ctx, master, clip, buffer, when, begin);
    }

    this.playing = true;
    this.startCtxTime = startCtx;
    this.startTimeline = playFrom;
    const remainingMs = (this.totalDuration - playFrom) * 1000 + 90;
    this.endTimer = window.setTimeout(() => {
      if (!this.playing) return;
      this.playing = false;
      this.startTimeline = this.totalDuration;
      this.nodes = [];
      this.onEnded?.();
    }, remainingMs);
    return true;
  }

  /** Pauses and returns the current arrangement position. */
  pause(): number {
    const position = this.currentTime;
    this.stopSources();
    this.playing = false;
    this.startTimeline = position;
    return position;
  }

  stop(): void {
    this.stopSources();
    this.playing = false;
    this.startTimeline = 0;
  }

  /** Auditions a single whole section without affecting the arrangement. */
  async audition(
    buffer: AudioBuffer,
    start: number,
    duration: number,
    onEnded?: () => void,
  ): Promise<void> {
    this.stopPreview();
    const ctx = this.ensureContext();
    await ctx.resume();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    const fade = Math.min(0.025, duration / 4);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(1, now + fade);
    gain.gain.setValueAtTime(1, now + Math.max(fade, duration - fade));
    gain.gain.linearRampToValueAtTime(0.0001, now + duration);
    source.connect(gain);
    gain.connect(this.master!);
    const node = { source, gain };
    source.onended = () => {
      if (this.previewSource === node) {
        this.previewSource = null;
        gain.disconnect();
        onEnded?.();
      }
    };
    source.start(now, start, duration);
    this.previewSource = node;
  }

  stopPreview(): void {
    if (this.previewSource) {
      const { source, gain } = this.previewSource;
      this.previewSource = null;
      try {
        source.stop();
      } catch {
        /* already ended */
      }
      source.disconnect();
      gain.disconnect();
    }
  }

  private stopSources(): void {
    if (this.endTimer !== null) {
      window.clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    for (const { source, gain } of this.nodes) {
      try {
        source.stop();
      } catch {
        /* already ended */
      }
      source.disconnect();
      gain.disconnect();
    }
    this.nodes = [];
  }

  dispose(): void {
    this.stop();
    this.stopPreview();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.master = null;
    }
  }
}

/** Renders the exact same multi-deck arrangement to a 256 kbps MP3. */
export async function renderSectionArrangementMp3(
  decks: MashupDeck[],
  buffersById: Map<string, AudioBuffer>,
  onProgress?: (progress: number) => void,
): Promise<Blob> {
  const layout = layoutDecks(decks);
  if (!layout.clips.length || layout.totalDuration <= 0) {
    throw new Error('Add at least one section block first.');
  }
  const firstBuffer = buffersById.get(layout.clips[0].entry.block.trackId);
  if (!firstBuffer) throw new Error('The source audio for this arrangement is unavailable.');
  const sampleRate = firstBuffer.sampleRate;
  const offline = new OfflineAudioContext(2, Math.ceil(layout.totalDuration * sampleRate), sampleRate);
  const master = offline.createGain();
  master.gain.value = 0.95;
  const limiter = offline.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 10;
  limiter.ratio.value = 4;
  limiter.attack.value = 0.005;
  limiter.release.value = 0.12;
  master.connect(limiter);
  limiter.connect(offline.destination);

  for (const clip of layout.clips) {
    const buffer = buffersById.get(clip.entry.block.trackId);
    if (!buffer) continue;
    const source = offline.createBufferSource();
    source.buffer = buffer;
    const gain = offline.createGain();
    source.connect(gain);
    gain.connect(master);
    scheduleClipEnvelope(gain.gain, clip.startAt, clip, clip.startAt);
    const duration = Math.min(clip.endAt - clip.startAt, buffer.duration - clip.entry.block.start);
    if (duration > 0.01) source.start(clip.startAt, clip.entry.block.start, duration);
  }

  onProgress?.(0.05);
  const rendered = await offline.startRendering();
  return audioBufferToMp3(rendered, 256, (p) => onProgress?.(0.05 + p * 0.95));
}
