import { audioBufferToMp3 } from './audio';
import {
  clipGain,
  layoutDecks,
  scheduleClipEnvelope,
  type MashupDeck,
  type ScheduledClip,
} from './sectionBlocks';
import type { PreparedSection } from './timeStretch';

type LiveNode = {
  source: AudioBufferSourceNode;
  gain: GainNode;
  clip: ScheduledClip;
};

/** Plays whole LinkSeg section blocks from every deck's beatmapped AudioBuffers
 *  in real time — no offline render wait, no stem separation and no key change.
 *  Volume envelopes and timeline positions can be reshaped live while playing. */
export class SectionBlockPlayer {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private nodes: LiveNode[] = [];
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
    prepared: PreparedSection,
    when: number,
    begin: number,
    fadeInSeconds = 0,
  ): void {
    const intoClip = begin - clip.startAt;
    const sourceOffset = prepared.offset + intoClip;
    const audibleDuration = Math.min(clip.endAt - begin, prepared.duration - intoClip);
    if (audibleDuration <= 0.01) return;
    const source = ctx.createBufferSource();
    source.buffer = prepared.buffer;
    const gain = ctx.createGain();
    source.connect(gain);
    gain.connect(destination);
    if (fadeInSeconds > 0) {
      const fadeEnd = Math.min(when + fadeInSeconds, when + audibleDuration);
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(clipGain(clip, begin + (fadeEnd - when)), fadeEnd);
      if (fadeEnd < when + audibleDuration) {
        scheduleClipEnvelope(gain.gain, fadeEnd, clip, begin + (fadeEnd - when));
      }
    } else {
      scheduleClipEnvelope(gain.gain, when, clip, begin);
    }
    source.start(when, sourceOffset, audibleDuration);
    this.nodes.push({ source, gain, clip });
  }

  private scheduleLayout(
    ctx: AudioContext,
    layout: ReturnType<typeof layoutDecks>,
    preparedById: Map<string, PreparedSection>,
    playFrom: number,
    startCtx: number,
    fadeInSeconds = 0,
  ): void {
    const master = this.master!;
    for (const clip of layout.clips) {
      if (clip.endAt <= playFrom) continue;
      const prepared = preparedById.get(clip.entry.block.id);
      if (!prepared) continue;
      const begin = Math.max(clip.startAt, playFrom);
      const when = startCtx + (begin - playFrom);
      this.scheduleClip(ctx, master, clip, prepared, when, begin, fadeInSeconds);
    }
    this.startCtxTime = startCtx;
    this.startTimeline = playFrom;
    const remainingMs = (this.totalDuration - playFrom) * 1000 + 90;
    if (this.endTimer !== null) window.clearTimeout(this.endTimer);
    this.endTimer = window.setTimeout(() => {
      if (!this.playing) return;
      this.playing = false;
      this.startTimeline = this.totalDuration;
      this.nodes = [];
      this.onEnded?.();
    }, remainingMs);
  }

  /** Schedules all decks from `fromTimeline` seconds into the arrangement. */
  play(
    decks: MashupDeck[],
    preparedById: Map<string, PreparedSection>,
    fromTimeline = 0,
    targetBpm: number | null = null,
  ): boolean {
    this.stopSources();
    const layout = layoutDecks(decks, targetBpm);
    this.totalDuration = layout.totalDuration;
    if (!layout.clips.length || this.totalDuration <= 0) {
      this.startTimeline = 0;
      return false;
    }

    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') void ctx.resume();
    const playFrom = Math.max(0, Math.min(fromTimeline, Math.max(0, this.totalDuration - 0.02)));
    this.scheduleLayout(ctx, layout, preparedById, playFrom, ctx.currentTime + 0.025);
    this.playing = true;
    return true;
  }

  /** Reshapes volume envelopes on active clips without restarting playback. */
  updateEnvelopes(decks: MashupDeck[], targetBpm: number | null = null): void {
    if (!this.playing || !this.ctx) return;
    const layout = layoutDecks(decks, targetBpm);
    this.totalDuration = layout.totalDuration;
    const byInstance = new Map(layout.clips.map((clip) => [clip.entry.instanceId, clip]));
    const timeline = this.currentTime;
    const now = this.ctx.currentTime;
    const anchor = now + 0.015;

    for (const node of this.nodes) {
      const clip = byInstance.get(node.clip.entry.instanceId);
      if (!clip || clip.endAt <= timeline) continue;
      const oldGain = clipGain(node.clip, timeline);
      const param = node.gain.gain;
      param.cancelScheduledValues(now);
      param.setValueAtTime(oldGain, now);
      param.linearRampToValueAtTime(clipGain(clip, timeline + 0.015), anchor);
      scheduleClipEnvelope(param, anchor, clip, timeline + 0.015);
      node.clip = clip;
    }
  }

  /** Re-schedules all clips from the current playhead after a timeline drag,
   *  keeping playback running continuously at the same position. */
  reschedule(
    decks: MashupDeck[],
    preparedById: Map<string, PreparedSection>,
    targetBpm: number | null = null,
  ): void {
    if (!this.playing || !this.ctx) return;
    const from = this.currentTime;
    const layout = layoutDecks(decks, targetBpm);
    this.totalDuration = layout.totalDuration;
    if (!layout.clips.length || this.totalDuration <= 0) {
      this.stop();
      this.onEnded?.();
      return;
    }
    // Overlap the old fade-out with the new fade-in so dragging never leaves a gap.
    this.stopSources(0.022);
    const playFrom = Math.max(0, Math.min(from, Math.max(0, this.totalDuration - 0.02)));
    this.scheduleLayout(this.ctx, layout, preparedById, playFrom, this.ctx.currentTime + 0.01, 0.012);
    this.playing = true;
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
    prepared: PreparedSection,
    onEnded?: () => void,
  ): Promise<void> {
    this.stopPreview();
    const ctx = this.ensureContext();
    await ctx.resume();
    const { buffer, offset, duration } = prepared;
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
    source.start(now, offset, duration);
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

  private stopSources(fade = 0): void {
    if (this.endTimer !== null) {
      window.clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    const now = this.ctx?.currentTime ?? 0;
    const timeline = this.currentTime;
    for (const { source, gain, clip } of this.nodes) {
      const param = gain.gain;
      const current = fade > 0 ? clipGain(clip, timeline) : 0;
      if (fade > 0) {
        param.cancelScheduledValues(now);
        param.setValueAtTime(current, now);
        param.linearRampToValueAtTime(0, now + fade);
      }
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
      };
      try {
        source.stop(fade > 0 ? now + fade : undefined);
      } catch {
        source.disconnect();
        gain.disconnect();
      }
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
  preparedById: Map<string, PreparedSection>,
  targetBpm: number | null = null,
  onProgress?: (progress: number) => void,
): Promise<Blob> {
  const layout = layoutDecks(decks, targetBpm);
  if (!layout.clips.length || layout.totalDuration <= 0) {
    throw new Error('Add at least one section block first.');
  }
  const firstPrepared = preparedById.get(layout.clips[0].entry.block.id);
  if (!firstPrepared) throw new Error('The beatmapped sections are not ready.');
  const sampleRate = firstPrepared.buffer.sampleRate;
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
    const prepared = preparedById.get(clip.entry.block.id);
    if (!prepared) continue;
    const source = offline.createBufferSource();
    source.buffer = prepared.buffer;
    const gain = offline.createGain();
    source.connect(gain);
    gain.connect(master);
    scheduleClipEnvelope(gain.gain, clip.startAt, clip, clip.startAt);
    if (prepared.duration > 0.01) source.start(clip.startAt, prepared.offset, prepared.duration);
  }

  onProgress?.(0.05);
  const rendered = await offline.startRendering();
  return audioBufferToMp3(rendered, 256, (p) => onProgress?.(0.05 + p * 0.95));
}
