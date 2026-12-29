import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import { SetMap } from './components/SetMap';
import { VolumeCurveEditor } from './components/VolumeCurveEditor';
import type { MixPlan, MixSettings, Track } from './types';
import {
  analyzeBuffer,
  audioBufferToMp3,
  buildLayeredMixPlan,
  clamp,
  decodeFile,
  fileDisplayName,
  formatTime,
  makeIdColor,
  renderLayeredMix,
  uid,
} from './lib/audio';
import { suggestCompatibleKeyGroup } from './lib/key';
import { SectionBlockPlayer, renderSectionArrangementMp3 } from './lib/blockPlayer';
import { analyzeTrackStructures } from './lib/mashupAi';
import { prepareBeatmappedSections, type PreparedSection } from './lib/timeStretch';
import {
  JOIN_OPTIONS,
  MAX_DECKS,
  VOLUME_CURVES,
  arrangeDraggedBlock,
  buildSectionBlocks,
  inspectArrangementHints,
  layoutDecks,
  makeDeck,
  makeDeckBlock,
  makeEnvelope,
  type DeckBlock,
  type JoinId,
  type MashupDeck,
  type ScheduledClip,
  type SectionBlock,
} from './lib/sectionBlocks';
import {
  disposeVocalRemovalWorker,
  isMobileOrLowMemoryDevice,
  isWebKitBrowser,
  makeSeparatedStemWav,
  type VocalStemMode,
} from './lib/vocalRemoval';

const ACCEPT = '.mp3,.wav,.ogg,.m4a,.aac,.flac,.aiff,.wma,audio/*';

const DEFAULT_SETTINGS: MixSettings = {
  style: 'club',
  transition: 8,
  targetMinutes: 8,
  introSeconds: 8,
  outroSeconds: 12,
};

const STYLES = [
  { id: 'club', name: 'Club', desc: 'Energy arc + bass swaps' },
  { id: 'progressive', name: 'Progressive', desc: 'Slow build & breakdown' },
  { id: 'peak', name: 'Peak Time', desc: 'High drive, fast blends' },
  { id: 'smooth', name: 'Smooth', desc: 'Gentle extended blends' },
] as const;

type MixVersion = {
  id: string;
  number: number;
  plan: MixPlan;
  url: string;
  duration: number;
};

type VocalRemovalOutput = {
  url: string;
  filename: string;
  sourceName: string;
  duration: number;
  target: 'track' | 'mix';
  mode: VocalStemMode;
};

const MAX_SAVED_VERSIONS = 6;
const VOCAL_RUN_ACTIVE_KEY = 'mixbuddy-vocal-run-active';

type LaneLayer = {
  id: string;
  trackId: string;
  startAt: number;
  endAt: number;
  band: string;
};

function LayerTimeline({ tracks, layers, totalDuration, playhead }: {
  tracks: Track[];
  layers: LaneLayer[];
  totalDuration: number;
  playhead: number;
}) {
  return (
    <>
      <div className="timeline-lanes-wrap">
        {tracks.filter((t) => layers.some((l) => l.trackId === t.id)).map((t) => (
          <div className="timeline-lane" key={t.id}>
            <div className="lane-label" title={t.name}>
              <span className="legend-dot" style={{ background: makeIdColor(t.id) }} />
              <span className="lane-name">{t.name}</span>
            </div>
            <div className="lane-track">
              {layers.filter((l) => l.trackId === t.id).map((l) => {
                const width = totalDuration > 0 ? ((l.endAt - l.startAt) / totalDuration) * 100 : 0;
                return (
                  <div
                    key={l.id}
                    className={`lane-seg lane-${l.band}`}
                    style={{
                      left: `${totalDuration > 0 ? (l.startAt / totalDuration) * 100 : 0}%`,
                      width: `${Math.max(0.35, width)}%`,
                      background: `linear-gradient(135deg, ${makeIdColor(t.id)}, ${makeIdColor(t.id)}99)`,
                    }}
                    title={`${t.name} · ${l.band} EQ · ${formatTime(l.startAt)}–${formatTime(l.endAt)}`}
                  >
                    {width > 6 && <span className="lane-band">{l.band}</span>}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {totalDuration > 0 && (
          <div className="timeline-playhead timeline-playhead-full" style={{ left: `calc(160px + (100% - 160px) * ${Math.min(1, playhead / totalDuration)})` }} />
        )}
      </div>
      <div className="timeline-scale timeline-scale-indented">
        <span>0:00</span>
        <span>{formatTime(totalDuration / 2)}</span>
        <span>{formatTime(totalDuration)}</span>
      </div>
    </>
  );
}

function App() {
  const [tracks, setTracks] = useState<Track[]>([]);
  const [settings, setSettings] = useState<MixSettings>(DEFAULT_SETTINGS);
  const [compatibleOnly, setCompatibleOnly] = useState(false);
  const [versions, setVersions] = useState<MixVersion[]>([]);
  const [activeVersionId, setActiveVersionId] = useState<string | null>(null);
  const [vocalTarget, setVocalTarget] = useState<'track' | 'mix'>('track');
  const [vocalOutputMode, setVocalOutputMode] = useState<VocalStemMode>('instrumental');
  const [vocalTrackId, setVocalTrackId] = useState('');
  const [vocalOutput, setVocalOutput] = useState<VocalRemovalOutput | null>(null);
  const [vocalProgress, setVocalProgress] = useState(0);
  const [vocalMessage, setVocalMessage] = useState('');
  const [vocalCrashNotice, setVocalCrashNotice] = useState(() => {
    try {
      const crashed = Boolean(sessionStorage.getItem(VOCAL_RUN_ACTIVE_KEY));
      if (crashed) sessionStorage.removeItem(VOCAL_RUN_ACTIVE_KEY);
      return crashed;
    } catch {
      return false;
    }
  });
  const [isRemovingVocals, setIsRemovingVocals] = useState(false);

  const [mashupTrackSelection, setMashupTrackSelection] = useState<string[] | null>(null);
  const [blockLibraryFilter, setBlockLibraryFilter] = useState('all');
  const [isAnalyzingSections, setIsAnalyzingSections] = useState(false);
  const [sectionProgress, setSectionProgress] = useState(0);
  const [sectionMessage, setSectionMessage] = useState('');
  const [decks, setDecks] = useState<MashupDeck[]>(() => [
    makeDeck('deck-a', 'Deck A'),
    makeDeck('deck-b', 'Deck B'),
  ]);
  const [activeDeckId, setActiveDeckId] = useState('deck-a');
  const [defaultJoin, setDefaultJoin] = useState<JoinId>('cut');
  const [metronomeEnabled, setMetronomeEnabled] = useState(false);
  const [beatmapEnabled, setBeatmapEnabled] = useState(true);
  const [useAutoTargetBpm, setUseAutoTargetBpm] = useState(true);
  const [customTargetBpm, setCustomTargetBpm] = useState(124);
  const [isPreparingBeatmap, setIsPreparingBeatmap] = useState(false);
  const [beatmapProgress, setBeatmapProgress] = useState(0);
  const [isBlockPlaying, setIsBlockPlaying] = useState(false);
  const [blockPlayhead, setBlockPlayhead] = useState(0);
  const [auditioningBlockId, setAuditioningBlockId] = useState<string | null>(null);
  const [isExportingBlocks, setIsExportingBlocks] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [blockExportUrl, setBlockExportUrl] = useState<string | null>(null);

  const [isRendering, setIsRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [duration, setDuration] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const vocalOutputUrlRef = useRef<string | null>(null);
  const versionUrlsRef = useRef(new Set<string>());
  const versionCounterRef = useRef(0);
  const generationTokenRef = useRef(0);
  const sectionAnalysisTokenRef = useRef(0);
  const blockPlayerRef = useRef<SectionBlockPlayer | null>(null);
  const blockExportUrlRef = useRef<string | null>(null);
  const decksRef = useRef<MashupDeck[]>(decks);
  /** WSOLA cache keyed by `${block.id}@${factor}` (internal to prepareBeatmappedSections). */
  const preparedSectionsRef = useRef<Map<string, PreparedSection>>(new Map());
  /** Live playback map keyed by plain `block.id`, as expected by SectionBlockPlayer. */
  const livePreparedRef = useRef<Map<string, PreparedSection>>(new Map());
  const preparedBpmRef = useRef<number | null | undefined>(undefined);
  const prepareQueueRef = useRef<Promise<Map<string, PreparedSection>> | null>(null);
  const auditionTokenRef = useRef(0);
  const timelineDragRef = useRef<{
    instanceId: string;
    copyInstanceId: string;
    initialStart: number;
    startX: number;
    startY: number;
    laneWidth: number;
    totalDuration: number;
    baseDecks: MashupDeck[];
    lastSignature: string;
    lastRawStart: number;
    lastDeckId: string | undefined;
    lastCopy: boolean;
    moved: boolean;
    lastAppliedAt: number;
  } | null>(null);
  const suppressTimelineClickRef = useRef(false);
  const [dragReadout, setDragReadout] = useState<string | null>(null);

  const readyTracks = useMemo(() => tracks.filter((t) => t.status === 'ready'), [tracks]);
  const suggestedTrackIds = useMemo(
    () => suggestCompatibleKeyGroup(readyTracks.flatMap((track) => {
      const key = track.analysis?.key;
      return key ? [{ id: track.id, key }] : [];
    })),
    [readyTracks],
  );
  const suggestedTracks = useMemo(
    () => readyTracks.filter((track) => suggestedTrackIds.has(track.id)),
    [readyTracks, suggestedTrackIds],
  );
  const suggestedKeyConfidence = suggestedTracks.length
    ? Math.round(suggestedTracks.reduce((sum, track) => sum + (track.analysis?.key.confidence ?? 0), 0) / suggestedTracks.length * 100)
    : 0;
  const lowConfidenceSuggestedCount = suggestedTracks.filter((track) => (track.analysis?.key.confidence ?? 0) < 0.15).length;
  const mixTracks = compatibleOnly ? suggestedTracks : readyTracks;
  const analyzing = tracks.some((t) => t.status === 'decoding' || t.status === 'analyzing');
  const activeVersion = versions.find((version) => version.id === activeVersionId) ?? null;
  const plan = activeVersion?.plan ?? null;
  const mixUrl = activeVersion?.url ?? null;
  const mashupTrackIds = useMemo(() => readyTracks
    .filter((track) => !mashupTrackSelection || mashupTrackSelection.includes(track.id))
    .map((track) => track.id), [readyTracks, mashupTrackSelection]);
  const selectedMashupTracks = useMemo(
    () => readyTracks.filter((track) => mashupTrackIds.includes(track.id)),
    [readyTracks, mashupTrackIds],
  );
  const allSectionBlocks = useMemo(() => buildSectionBlocks(readyTracks), [readyTracks]);
  const sectionBlocks = useMemo(
    () => allSectionBlocks.filter((block) => mashupTrackIds.includes(block.trackId)),
    [allSectionBlocks, mashupTrackIds],
  );
  const filteredSectionBlocks = useMemo(
    () => blockLibraryFilter === 'all'
      ? sectionBlocks
      : sectionBlocks.filter((block) => block.trackId === blockLibraryFilter),
    [sectionBlocks, blockLibraryFilter],
  );
  const analyzedTrackCount = readyTracks.filter((track) => track.sections?.length).length;
  const validDecks = useMemo(() => {
    const validIds = new Set(allSectionBlocks.map((block) => block.id));
    return decks.map((deck) => ({
      ...deck,
      blocks: deck.blocks.filter((entry) => validIds.has(entry.block.id)),
    }));
  }, [allSectionBlocks, decks]);
  const arrangementBlocks = useMemo(() => {
    const unique = new Map<string, SectionBlock>();
    for (const deck of validDecks) {
      for (const entry of deck.blocks) unique.set(entry.block.id, entry.block);
    }
    return [...unique.values()];
  }, [validDecks]);
  const autoTargetBpm = useMemo(() => {
    const bpms = (arrangementBlocks.length ? arrangementBlocks : sectionBlocks)
      .map((block) => block.bpm)
      .filter((bpm) => bpm > 0)
      .sort((a, b) => a - b);
    if (!bpms.length) return 120;
    const middle = Math.floor(bpms.length / 2);
    const median = bpms.length % 2 ? bpms[middle] : (bpms[middle - 1] + bpms[middle]) / 2;
    return Math.round(median * 2) / 2;
  }, [arrangementBlocks, sectionBlocks]);
  const targetBpm = beatmapEnabled
    ? (useAutoTargetBpm ? autoTargetBpm : customTargetBpm)
    : null;
  const metronomeBpm = targetBpm ?? autoTargetBpm;
  const arrangement = useMemo(() => layoutDecks(validDecks, targetBpm), [validDecks, targetBpm]);
  const arrangementHints = useMemo(() => inspectArrangementHints(
    validDecks,
    new Map(readyTracks.flatMap((track) => (
      track.analysis ? [[track.id, track.analysis.key] as const] : []
    ))),
    new Map(readyTracks.map((track) => [track.id, track.analysis?.bpm ?? 0])),
    targetBpm,
  ), [validDecks, readyTracks, targetBpm]);
  const activeClip = useMemo(() => {
    for (let i = arrangement.clips.length - 1; i >= 0; i--) {
      const clip = arrangement.clips[i];
      if (blockPlayhead >= clip.startAt && blockPlayhead < clip.endAt) return clip;
    }
    return null;
  }, [arrangement.clips, blockPlayhead]);
  const activeDeck = validDecks.find((deck) => deck.id === activeDeckId) ?? validDecks[0] ?? null;
  const totalBlockCount = validDecks.reduce((sum, deck) => sum + deck.blocks.length, 0);
  const selectedVocalTrack = readyTracks.find((track) => track.id === vocalTrackId) ?? readyTracks[0] ?? null;
  const isConstrainedDevice = useMemo(() => isMobileOrLowMemoryDevice(), []);
  const isWebKit = useMemo(() => isWebKitBrowser(), []);
  const showMobileMixAdvisory = isConstrainedDevice
    && !isWebKit
    && vocalTarget === 'mix'
    && (activeVersion?.duration ?? 0) >= 120;

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 2800);
  };

  // Cleanup object URL
  useEffect(() => {
    const urls = versionUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  useEffect(() => () => {
    if (vocalOutputUrlRef.current) URL.revokeObjectURL(vocalOutputUrlRef.current);
    disposeVocalRemovalWorker();
  }, []);

  useEffect(() => () => {
    blockPlayerRef.current?.dispose();
    if (blockExportUrlRef.current) URL.revokeObjectURL(blockExportUrlRef.current);
  }, []);

  // Drive the playhead smoothly while the real-time block sequencer is running.
  useEffect(() => {
    if (!isBlockPlaying) return;
    let frame = 0;
    const tick = () => {
      if (blockPlayerRef.current) setBlockPlayhead(blockPlayerRef.current.currentTime);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isBlockPlaying]);

  const stopBlockPlayback = useCallback(() => {
    const player = blockPlayerRef.current;
    player?.stop();
    player?.stopPreview();
    setAuditioningBlockId(null);
    setIsBlockPlaying(false);
    setBlockPlayhead(0);
  }, []);

  // The live prepared map only holds sections at the current target tempo.
  useEffect(() => {
    livePreparedRef.current.clear();
    preparedBpmRef.current = targetBpm;
  }, [targetBpm]);

  /** Ensures every needed whole section is beatmapped to the shared tempo.
   *  Stretched regions are cached so replays and exports are instant, and the
   *  live map keyed by block.id is kept in sync for non-stopping edits. */
  const ensurePreparedSections = useCallback(async (blocks: SectionBlock[]) => {
    const originals = new Map(readyTracks.flatMap((track) => (
      track.buffer ? [[track.id, track.buffer] as const] : []
    )));
    if (preparedBpmRef.current !== targetBpm) {
      livePreparedRef.current.clear();
      preparedBpmRef.current = targetBpm;
    }
    setIsPreparingBeatmap(true);
    setBeatmapProgress(0);
    try {
      const prepared = await prepareBeatmappedSections(
        blocks,
        originals,
        targetBpm,
        preparedSectionsRef.current,
        (progress) => setBeatmapProgress(progress),
      );
      for (const [id, section] of prepared) livePreparedRef.current.set(id, section);
      return prepared;
    } finally {
      setIsPreparingBeatmap(false);
      setBeatmapProgress(0);
    }
  }, [readyTracks, targetBpm]);

  /** Re-schedules live clips, preparing any newly added block first if needed. */
  const rescheduleLive = useCallback((next: MashupDeck[]) => {
    const player = blockPlayerRef.current;
    if (!player?.isPlaying) return;
    const missing: SectionBlock[] = [];
    const seen = new Set<string>();
    for (const deck of next) {
      for (const entry of deck.blocks) {
        if (seen.has(entry.block.id) || livePreparedRef.current.has(entry.block.id)) continue;
        seen.add(entry.block.id);
        missing.push(entry.block);
      }
    }
    if (!missing.length) {
      player.reschedule(next, livePreparedRef.current, targetBpm);
      return;
    }
    if (!prepareQueueRef.current) {
      prepareQueueRef.current = ensurePreparedSections(missing)
        .catch((error) => {
          console.error(error);
          return livePreparedRef.current;
        })
        .finally(() => { prepareQueueRef.current = null; });
    }
    void prepareQueueRef.current.then(() => {
      if (blockPlayerRef.current?.isPlaying) {
        blockPlayerRef.current.reschedule(decksRef.current, livePreparedRef.current, targetBpm);
      }
    });
  }, [ensurePreparedSections, targetBpm]);

  /** Applies an arrangement change without interrupting live playback. */
  const applyDecks = useCallback((next: MashupDeck[], mode: 'timing' | 'envelope' = 'timing') => {
    decksRef.current = next;
    setDecks(next);
    setBlockExportUrl(null);
    const player = blockPlayerRef.current;
    if (!player?.isPlaying) return;
    if (mode === 'envelope') player.updateEnvelopes(next, targetBpm);
    else rescheduleLive(next);
  }, [rescheduleLive, targetBpm]);

  const getBlockPlayer = useCallback(() => {
    if (!blockPlayerRef.current) {
      blockPlayerRef.current = new SectionBlockPlayer(() => {
        setIsBlockPlaying(false);
        setBlockPlayhead(blockPlayerRef.current?.duration ?? 0);
      });
    }
    return blockPlayerRef.current;
  }, []);

  useEffect(() => {
    blockPlayerRef.current?.setMetronome(metronomeEnabled, metronomeBpm);
  }, [metronomeEnabled, metronomeBpm]);

  const clearGeneratedVersions = useCallback(() => {
    generationTokenRef.current++;
    sectionAnalysisTokenRef.current++;
    versionCounterRef.current = 0;
    audioRef.current?.pause();
    blockPlayerRef.current?.stop();
    for (const version of versions) {
      URL.revokeObjectURL(version.url);
      versionUrlsRef.current.delete(version.url);
    }
    setVersions([]);
    setActiveVersionId(null);
    setIsPlaying(false);
    setPlayhead(0);
    setDuration(0);
    stopBlockPlayback();
    setDecks((previous) => previous.map((deck) => ({ ...deck, blocks: [] })));
    setBlockExportUrl(null);
    if (blockExportUrlRef.current) {
      URL.revokeObjectURL(blockExportUrlRef.current);
      blockExportUrlRef.current = null;
    }
  }, [versions, stopBlockPlayback]);

  const updateTrack = useCallback((id: string, patch: Partial<Track>) => {
    setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const processFiles = useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files).filter(
      (f) => f.type.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac|aiff|wma)$/i.test(f.name),
    );
    if (list.length === 0) {
      showToast('No supported audio files found.');
      return;
    }

    const newTracks: Track[] = list.map((file) => ({
      id: uid(),
      file,
      name: fileDisplayName(file.name),
      size: file.size,
      status: 'pending' as const,
      artHue: Math.floor(Math.random() * 360),
    }));

    setTracks((prev) => [...prev, ...newTracks]);
    clearGeneratedVersions();

    // Analyze sequentially to keep UI responsive
    for (const track of newTracks) {
      updateTrack(track.id, { status: 'decoding' });
      try {
        const buffer = await decodeFile(track.file);
        updateTrack(track.id, { status: 'analyzing', buffer });
        // yield to UI
        await new Promise((r) => setTimeout(r, 30));
        const analysis = analyzeBuffer(buffer);
        updateTrack(track.id, { status: 'ready', analysis });
      } catch (err) {
        console.error(err);
        updateTrack(track.id, { status: 'error', error: 'Could not decode this file.' });
      }
    }
  }, [clearGeneratedVersions, updateTrack]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files?.length) void processFiles(e.dataTransfer.files);
  }, [processFiles]);

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) void processFiles(e.target.files);
    e.target.value = '';
  };

  const removeTrack = (id: string) => {
    setTracks((prev) => prev.filter((t) => t.id !== id));
    clearGeneratedVersions();
  };

  const moveTrack = (id: string, dir: -1 | 1) => {
    setTracks((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      if (idx < 0) return prev;
      const next = idx + dir;
      if (next < 0 || next >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(next, 0, item);
      return copy;
    });
    clearGeneratedVersions();
  };

  const clearAll = () => {
    setTracks([]);
    clearGeneratedVersions();
  };

  const handleGenerate = async () => {
    if (mixTracks.length < 2) {
      showToast(compatibleOnly
        ? 'The suggested key-compatible set needs at least 2 tracks. Add a compatible track or turn off the key filter.'
        : 'Add at least 2 analyzed tracks to build a mix.');
      return;
    }
    setIsRendering(true);
    setRenderProgress(0);
    setIsPlaying(false);
    audioRef.current?.pause();
    stopBlockPlayback();
    const generationToken = ++generationTokenRef.current;
    try {
      // Use the current tracks list order but only ready ones
      const orderedReady = tracks.filter((t) => t.status === 'ready'
        && (!compatibleOnly || suggestedTrackIds.has(t.id)));
      const variation = versionCounterRef.current;
      const nextPlan = buildLayeredMixPlan(orderedReady, settings, variation);
      // small yield so UI updates
      await new Promise((r) => setTimeout(r, 50));
      const buffer = await renderLayeredMix(orderedReady, nextPlan, (p) => setRenderProgress(p * 0.7));
      const mp3 = await audioBufferToMp3(buffer, 256, (p) => setRenderProgress(0.7 + p * 0.3));
      if (generationToken !== generationTokenRef.current) return;
      const url = URL.createObjectURL(mp3);
      const nextNumber = versionCounterRef.current + 1;
      const version: MixVersion = {
        id: `mix-version-${nextNumber}`,
        number: nextNumber,
        plan: nextPlan,
        url,
        duration: buffer.duration,
      };
      versionUrlsRef.current.add(url);
      const nextVersions = [...versions, version];
      if (nextVersions.length > MAX_SAVED_VERSIONS) {
        const [oldest] = nextVersions;
        URL.revokeObjectURL(oldest.url);
        versionUrlsRef.current.delete(oldest.url);
        nextVersions.shift();
      }
      versionCounterRef.current = nextNumber;
      setVersions(nextVersions);
      setActiveVersionId(version.id);
      setDuration(buffer.duration);
      setPlayhead(0);
      showToast(`Version ${nextNumber} is ready. Generate another to explore a different arrangement.`);
    } catch (err) {
      console.error(err);
      showToast('Something went wrong while rendering the mix.');
    } finally {
      setIsRendering(false);
      setRenderProgress(1);
    }
  };

  const selectVersion = (version: MixVersion) => {
    audioRef.current?.pause();
    setActiveVersionId(version.id);
    setDuration(version.duration);
    setPlayhead(0);
    setIsPlaying(false);
  };

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      const player = blockPlayerRef.current;
      player?.stop();
      player?.stopPreview();
      setAuditioningBlockId(null);
      setIsBlockPlaying(false);
      try {
        await audio.play();
        setIsPlaying(true);
      } catch {
        /* ignore */
      }
    } else {
      audio.pause();
      setIsPlaying(false);
    }
  };

  const onTimeUpdate = () => {
    const audio = audioRef.current;
    if (!audio) return;
    setPlayhead(audio.currentTime);
    setDuration(audio.duration || duration);
  };

  const onSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const audio = audioRef.current;
    if (!audio) return;
    const t = Number(e.target.value);
    audio.currentTime = t;
    setPlayhead(t);
  };

  const downloadMix = () => {
    if (!mixUrl || !activeVersion) return;
    const a = document.createElement('a');
    a.href = mixUrl;
    a.download = `mixbuddy-mix-v${activeVersion.number}-${new Date().toISOString().slice(0, 10)}.mp3`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const toggleMashupTrack = (id: string) => {
    setMashupTrackSelection((prev) => {
      const current = prev ?? readyTracks.map((track) => track.id);
      return current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
    });
    setBlockLibraryFilter((prev) => (prev === id ? 'all' : prev));
  };

  const selectAllMashupTracks = () => setMashupTrackSelection(null);
  const clearMashupSelection = () => setMashupTrackSelection([]);

  const handleAnalyzeSections = async (force = false) => {
    const targets = selectedMashupTracks.filter((track) => track.buffer && track.analysis);
    if (!targets.length) {
      showToast('Select at least one ready track to analyze.');
      return;
    }
    stopBlockPlayback();
    if (force) {
      setDecks((previous) => previous.map((deck) => ({ ...deck, blocks: [] })));
    }
    setIsAnalyzingSections(true);
    setSectionProgress(0);
    setSectionMessage('Loading local section model…');
    const token = ++sectionAnalysisTokenRef.current;
    try {
      const analyzed = await analyzeTrackStructures(targets, (progress, message) => {
        setSectionProgress(progress);
        setSectionMessage(message);
      }, force);
      if (token !== sectionAnalysisTokenRef.current) return;
      const byId = new Map(analyzed.map((track) => [track.id, track]));
      setTracks((previous) => previous.map((track) => byId.get(track.id) ?? track));
      const total = analyzed.reduce((count, track) => count + (track.sections?.length ?? 0), 0);
      showToast(total
        ? `${total} whole section${total === 1 ? '' : 's'} available across ${analyzed.length} track${analyzed.length === 1 ? '' : 's'}.`
        : 'No clear sections found — try another track or re-analyze.');
    } catch (error) {
      console.error(error);
      showToast('Local section analysis failed. Please try again.');
    } finally {
      setIsAnalyzingSections(false);
      setSectionProgress(0);
      setSectionMessage('');
    }
  };

  const handleAddBlock = (block: SectionBlock) => {
    const targetDeckId = activeDeck?.id ?? validDecks[0]?.id;
    if (!targetDeckId) return;
    applyDecks(decksRef.current.map((deck) => (
      deck.id === targetDeckId
        ? { ...deck, blocks: [...deck.blocks, makeDeckBlock(block, defaultJoin)] }
        : deck
    )));
  };

  const handleMoveBlockToDeck = (fromDeckId: string, instanceId: string, toDeckId: string) => {
    if (fromDeckId === toDeckId) return;
    const source = decks.find((deck) => deck.id === fromDeckId);
    const entry = source?.blocks.find((item) => item.instanceId === instanceId);
    if (!entry) return;
    applyDecks(decks.map((deck) => {
      if (deck.id === fromDeckId) {
        return { ...deck, blocks: deck.blocks.filter((item) => item.instanceId !== instanceId) };
      }
      if (deck.id === toDeckId) {
        return { ...deck, blocks: [...deck.blocks, entry] };
      }
      return deck;
    }));
  };

  const handleUpdateDeckBlock = (
    deckId: string,
    instanceId: string,
    patch: Partial<Pick<DeckBlock, 'join' | 'envelope' | 'curve'>>,
  ) => {
    const next = decksRef.current.map((deck) => (
      deck.id === deckId
        ? {
          ...deck,
          blocks: deck.blocks.map((entry) => (
            entry.instanceId === instanceId ? { ...entry, ...patch } : entry
          )),
        }
        : deck
    ));
    const envelopeOnly = Object.keys(patch).every((key) => key === 'envelope' || key === 'curve');
    applyDecks(next, envelopeOnly ? 'envelope' : 'timing');
  };

  const handleMoveDeckBlock = (deckId: string, index: number, direction: -1 | 1) => {
    applyDecks(decks.map((deck) => {
      if (deck.id !== deckId) return deck;
      const target = index + direction;
      if (target < 0 || target >= deck.blocks.length) return deck;
      const copy = [...deck.blocks];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return { ...deck, blocks: copy };
    }));
  };

  const handleRemoveDeckBlock = (deckId: string, instanceId: string) => {
    applyDecks(decks.map((deck) => (
      deck.id === deckId
        ? { ...deck, blocks: deck.blocks.filter((entry) => entry.instanceId !== instanceId) }
        : deck
    )));
  };

  const invalidateBeatmapOutput = () => {
    stopBlockPlayback();
    setBlockExportUrl(null);
  };

  const handleAlignDeckToEnd = (deckId: string) => {
    const reference = validDecks.find((deck) => deck.id !== deckId
      && deck.blocks.length > 0) ?? null;
    const targetOffset = reference
      ? Math.max(...arrangement.clips
        .filter((clip) => clip.deckId === reference.id)
        .map((clip) => clip.endAt), 0)
      : 0;
    const deck = decks.find((item) => item.id === deckId);
    if (!deck) return;
    const delta = Math.round((targetOffset - Math.max(0, deck.startAt)) * 20) / 20;
    applyDecks(decks.map((item) => (
      item.id === deckId
        ? { ...item, startAt: Math.max(0, item.startAt + delta) }
        : item
    )));
  };

  const handleAddDeck = () => {
    if (decks.length >= MAX_DECKS) return;
    const letter = String.fromCharCode(65 + decks.length);
    const id = `deck-${letter.toLowerCase()}-${uid().slice(0, 4)}`;
    applyDecks([...decks, makeDeck(id, `Deck ${letter}`)]);
    setActiveDeckId(id);
  };

  const handleRemoveDeck = (deckId: string) => {
    if (decks.length <= 1) return;
    const nextDecks = decks.filter((deck) => deck.id !== deckId);
    applyDecks(nextDecks);
    if (activeDeckId === deckId) setActiveDeckId(nextDecks[0]?.id ?? '');
  };

  const handleAuditionBlock = (block: SectionBlock) => {
    const player = getBlockPlayer();
    const key = `${block.id}:${block.start}`;
    if (auditioningBlockId === key) {
      player.stopPreview();
      setAuditioningBlockId(null);
      return;
    }
    const token = ++auditionTokenRef.current;
    player.stop();
    setIsBlockPlaying(false);
    void ensurePreparedSections([block])
      .then((prepared) => {
        if (token !== auditionTokenRef.current) return;
        const section = prepared.get(block.id);
        if (!section) return;
        return player.audition(section, () => {
          if (token === auditionTokenRef.current) setAuditioningBlockId(null);
        }).then(() => {
          if (token === auditionTokenRef.current) setAuditioningBlockId(key);
        });
      })
      .catch((error) => {
        console.error(error);
        showToast('Could not preview this section.');
      });
  };

  const handleToggleBlockPlay = async () => {
    if (isPreparingBeatmap) return;
    const player = getBlockPlayer();
    if (player.isPlaying) {
      const position = player.pause();
      setIsBlockPlaying(false);
      setBlockPlayhead(position);
      return;
    }
    if (!totalBlockCount) {
      showToast('Add section blocks to your timeline first.');
      return;
    }
    player.stopPreview();
    setAuditioningBlockId(null);
    audioRef.current?.pause();
    setIsPlaying(false);
    const resumeAt = blockPlayhead >= arrangement.totalDuration - 0.05 ? 0 : blockPlayhead;
    try {
      const prepared = await ensurePreparedSections(arrangementBlocks);
      player.setMetronome(metronomeEnabled, metronomeBpm);
      const started = player.play(validDecks, prepared, resumeAt, targetBpm);
      if (started) {
        setIsBlockPlaying(true);
        setBlockPlayhead(resumeAt);
      } else {
        showToast('Could not start playback of these sections.');
      }
    } catch (error) {
      console.error(error);
      showToast('Could not beatmap these sections to the target tempo.');
    }
  };

  const handleSeekBlocks = (time: number) => {
    setBlockPlayhead(time);
    const player = blockPlayerRef.current;
    if (!player?.isPlaying) return;
    const missing = arrangementBlocks.filter((block) => !livePreparedRef.current.has(block.id));
    if (missing.length) {
      void ensurePreparedSections(missing)
        .then(() => {
          if (blockPlayerRef.current?.isPlaying) {
            blockPlayerRef.current.play(validDecks, livePreparedRef.current, time, targetBpm);
          }
        })
        .catch((error) => console.error(error));
      return;
    }
    player.play(validDecks, livePreparedRef.current, time, targetBpm);
  };

  const laneDeckIdAtY = (y: number): string | null => {
    const lanes = Array.from(document.querySelectorAll('[data-deck-id]'));
    for (const lane of lanes) {
      const rect = lane.getBoundingClientRect();
      if (y >= rect.top && y <= rect.bottom) return lane.getAttribute('data-deck-id');
    }
    return null;
  };

  const handleTimelinePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    clip: ScheduledClip,
  ) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const lane = event.currentTarget.closest('.block-timeline-lane');
    const laneWidth = lane?.getBoundingClientRect().width ?? 1;
    const snapshot = decksRef.current;
    timelineDragRef.current = {
      instanceId: clip.entry.instanceId,
      copyInstanceId: uid(),
      initialStart: clip.startAt,
      startX: event.clientX,
      startY: event.clientY,
      laneWidth: Math.max(1, laneWidth),
      totalDuration: arrangement.totalDuration,
      baseDecks: snapshot,
      lastSignature: snapshot.map((d) => `${d.id}:${d.blocks.map((b) => b.instanceId).join(',')}`).join('|'),
      lastRawStart: clip.startAt,
      lastDeckId: clip.deckId,
      lastCopy: Boolean(event.ctrlKey || event.metaKey),
      moved: false,
      lastAppliedAt: 0,
    };
    suppressTimelineClickRef.current = false;
    event.currentTarget.closest('.block-timeline')?.setPointerCapture(event.pointerId);
  };

  const handleTimelinePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = timelineDragRef.current;
    if (!drag) return;
    event.stopPropagation();
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    const isCopy = Boolean(event.ctrlKey || event.metaKey);
    if (!drag.moved && Math.hypot(dx, dy) < 5 && isCopy === drag.lastCopy) return;
    const wasMoved = drag.moved;
    drag.moved = true;
    drag.lastCopy = isCopy;
    const now = performance.now();
    if (wasMoved && now - drag.lastAppliedAt < 120) return;
    drag.lastAppliedAt = now;

    const rawStart = Math.max(0, drag.initialStart + dx / drag.laneWidth * drag.totalDuration);
    const fallbackDeck = drag.baseDecks.find((d) => d.blocks.some((b) => b.instanceId === drag.instanceId))?.id;
    const targetDeck = laneDeckIdAtY(event.clientY) ?? drag.lastDeckId ?? fallbackDeck;
    const candidate = arrangeDraggedBlock(
      drag.baseDecks,
      drag.instanceId,
      rawStart,
      targetDeck,
      targetBpm,
      isCopy,
      drag.copyInstanceId,
    );
    const signature = candidate.decks
      .map((d) => `${d.id}:${d.blocks.map((b) => b.instanceId).join(',')}`).join('|');
    if (signature !== drag.lastSignature) {
      drag.lastSignature = signature;
      applyDecks(candidate.decks);
    }
    drag.lastRawStart = rawStart;
    drag.lastDeckId = candidate.deckId;
    const deckName = decksRef.current.find((d) => d.id === candidate.deckId)?.name ?? '';
    setDragReadout(`${isCopy ? 'Copy' : 'Move'} · ${formatTime(candidate.startAt)} · ${deckName}`.trim());
  };

  const handleTimelinePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = timelineDragRef.current;
    if (!drag) return;
    timelineDragRef.current = null;
    setDragReadout(null);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* capture already released */
    }
    if (!drag.moved) return;
    suppressTimelineClickRef.current = true;
    window.setTimeout(() => { suppressTimelineClickRef.current = false; }, 60);

    const dx = event.clientX - drag.startX;
    const rawStart = Math.max(0, drag.initialStart + dx / drag.laneWidth * drag.totalDuration);
    const isCopy = Boolean(event.ctrlKey || event.metaKey);
    const targetDeck = laneDeckIdAtY(event.clientY) ?? drag.lastDeckId;
    const candidate = arrangeDraggedBlock(
      drag.baseDecks,
      drag.instanceId,
      rawStart,
      targetDeck,
      targetBpm,
      isCopy,
      drag.copyInstanceId,
    );
    const signature = candidate.decks
      .map((d) => `${d.id}:${d.blocks.map((b) => b.instanceId).join(',')}`).join('|');
    if (signature !== drag.lastSignature) applyDecks(candidate.decks);
  };

  const handleTimelinePointerCancel = () => {
    const drag = timelineDragRef.current;
    if (!drag) return;
    timelineDragRef.current = null;
    setDragReadout(null);
    if (drag.moved) applyDecks(drag.baseDecks);
  };

  const handleExportBlocks = async () => {
    if (!totalBlockCount) {
      showToast('Add section blocks to your timeline first.');
      return;
    }
    setIsExportingBlocks(true);
    setExportProgress(0);
    try {
      const prepared = await ensurePreparedSections(arrangementBlocks);
      const blob = await renderSectionArrangementMp3(
        validDecks,
        prepared,
        targetBpm,
        (progress) => setExportProgress(progress),
      );
      if (blockExportUrlRef.current) URL.revokeObjectURL(blockExportUrlRef.current);
      const url = URL.createObjectURL(blob);
      blockExportUrlRef.current = url;
      setBlockExportUrl(url);
      showToast('Your section mashup MP3 is ready to download.');
    } catch (error) {
      console.error(error);
      showToast('Could not export this arrangement.');
    } finally {
      setIsExportingBlocks(false);
      setExportProgress(0);
    }
  };

  const downloadBlockMashup = () => {
    if (!blockExportUrl) return;
    const link = document.createElement('a');
    link.href = blockExportUrl;
    link.download = `mixbuddy-section-mashup-${new Date().toISOString().slice(0, 10)}.mp3`;
    link.click();
  };

  const handleRemoveVocals = async () => {
    if (isRemovingVocals) return;
    const sourceName = vocalTarget === 'track'
      ? selectedVocalTrack?.name
      : `Final mix · Version ${activeVersion?.number ?? ''}`.trim();
    if (vocalTarget === 'track' && !selectedVocalTrack?.buffer) {
      showToast('Choose a ready imported track first.');
      return;
    }
    if (vocalTarget === 'mix' && !mixUrl) {
      showToast('Generate or select a finished mix first.');
      return;
    }

    setIsRemovingVocals(true);
    setVocalCrashNotice(false);
    setVocalProgress(0);
    setVocalMessage(vocalTarget === 'mix' ? 'Loading the finished mix locally…' : 'Preparing the imported track…');
    setVocalOutput(null);
    if (vocalOutputUrlRef.current) {
      URL.revokeObjectURL(vocalOutputUrlRef.current);
      vocalOutputUrlRef.current = null;
    }
    try {
      // If iOS/Jetsam kills the tab, finally never runs and this flag explains
      // the reload on the next page load.
      try {
        sessionStorage.setItem(VOCAL_RUN_ACTIVE_KEY, '1');
      } catch {
        // Storage may be unavailable.
      }
      let sourceBuffer = selectedVocalTrack?.buffer;
      if (vocalTarget === 'mix' && mixUrl) {
        const response = await fetch(mixUrl);
        if (!response.ok) throw new Error('Could not read the selected mix for vocal separation.');
        const file = new File([await response.blob()], `mix-version-${activeVersion?.number ?? 1}.mp3`, {
          type: 'audio/mpeg',
        });
        sourceBuffer = await decodeFile(file);
      }
      if (!sourceBuffer) throw new Error('The selected audio could not be decoded.');

      const stemBlob = await makeSeparatedStemWav(sourceBuffer, vocalOutputMode, (progress, message) => {
        setVocalProgress(progress);
        setVocalMessage(message);
      });
      const url = URL.createObjectURL(stemBlob);
      if (vocalOutputUrlRef.current) URL.revokeObjectURL(vocalOutputUrlRef.current);
      vocalOutputUrlRef.current = url;
      const safeName = (sourceName || 'mixbuddy-audio')
        .replace(/[<>:"/\\|?*]/g, '-')
        .split('')
        .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
        .join('')
        .trim();
      const suffix = vocalOutputMode === 'vocals' ? 'acapella' : 'instrumental';
      const output: VocalRemovalOutput = {
        url,
        filename: `${safeName || 'mixbuddy-audio'}-${suffix}.wav`,
        sourceName: sourceName || 'Selected audio',
        duration: sourceBuffer.duration,
        target: vocalTarget,
        mode: vocalOutputMode,
      };
      setVocalOutput(output);
      setVocalProgress(1);
      setVocalMessage(`${vocalOutputMode === 'vocals' ? 'Acapella' : 'Instrumental'} ready · audio stayed on this device`);
      showToast(`${vocalOutputMode === 'vocals' ? 'Acapella' : 'Instrumental'} export is ready.`);
    } catch (error) {
      console.error(error);
      const message = error instanceof Error ? error.message : 'Vocal separation failed.';
      setVocalMessage(message);
      showToast(message);
    } finally {
      try {
        sessionStorage.removeItem(VOCAL_RUN_ACTIVE_KEY);
      } catch {
        // Storage may be unavailable.
      }
      setIsRemovingVocals(false);
    }
  };

  const downloadInstrumental = () => {
    if (!vocalOutput) return;
    const link = document.createElement('a');
    link.href = vocalOutput.url;
    link.download = vocalOutput.filename;
    link.click();
  };

  const addInstrumentalToTracks = async () => {
    if (!vocalOutput || vocalOutput.target !== 'track') return;
    try {
      const response = await fetch(vocalOutput.url);
      if (!response.ok) throw new Error('Could not read the generated audio.');
      const file = new File([await response.blob()], vocalOutput.filename, { type: 'audio/wav' });
      void processFiles([file]);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not add the generated audio to your tracks.');
    }
  };

  const totalDuration = readyTracks.reduce((acc, t) => acc + (t.analysis?.duration || 0), 0);
  const avgBpm = readyTracks.length
    ? Math.round((readyTracks.reduce((a, t) => a + (t.analysis?.bpm || 0), 0) / readyTracks.length) * 10) / 10
    : 0;

  return (
    <div className="app">
      <div className="bg-orb bg-orb-a" />
      <div className="bg-orb bg-orb-b" />
      <div className="bg-grid" />

      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <span className="brand-name">MixBuddy</span>
          <span className="brand-tag">AI DJ</span>
        </div>
        <div className="topbar-right">
          <a className="ghost-link" href="https://github.com/NovaPixelTech/MixBuddy" target="_blank" rel="noreferrer">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.477 2 12c0 4.42 2.865 8.17 6.839 9.49.5.092.682-.217.682-.482 0-.237-.008-.866-.013-1.7-2.782.604-3.369-1.34-3.369-1.34-.454-1.156-1.11-1.464-1.11-1.464-.908-.62.069-.608.069-.608 1.003.07 1.531 1.03 1.531 1.03.892 1.529 2.341 1.087 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.11-4.555-4.943 0-1.091.39-1.984 1.029-2.683-.103-.253-.446-1.27.098-2.647 0 0 .84-.269 2.75 1.025A9.578 9.578 0 0112 6.836c.85.004 1.705.115 2.504.337 1.909-1.294 2.747-1.025 2.747-1.025.546 1.377.203 2.394.1 2.647.64.699 1.028 1.592 1.028 2.683 0 3.842-2.339 4.687-4.566 4.935.359.309.678.919.678 1.852 0 1.336-.012 2.415-.012 2.743 0 .267.18.578.688.48C19.138 20.167 22 16.418 22 12c0-5.523-4.477-10-10-10z"/></svg>
            <span>GitHub</span>
          </a>
        </div>
      </header>

      <main className="main">
        <section className="hero">
          <p className="eyebrow">
            <span className="eyebrow-dot" />
            Your personal AI DJ
          </p>
          <h1 className="hero-title">
            Drop your tracks.
            <span className="hero-title-accent"> Get a real mix.</span>
          </h1>
          <p className="hero-lead">
            MixBuddy detects beats and energy, sequences tracks by tempo continuity and the style's energy arc, then beatmatches them with phase-locked phrase transitions, smooth EQ bass swaps and clean mastering &mdash; or lets LinkSeg label whole sections of your tracks so you can arrange them as intact blocks and play your own mashup in real time. All local, all in your browser.
          </p>
          <div className="hero-stats">
            <div className="stat">
              <span className="stat-value">{tracks.length}</span>
              <span className="stat-label">Tracks</span>
            </div>
            <div className="stat-divider" />
            <div className="stat">
              <span className="stat-value">{readyTracks.length ? formatTime(totalDuration) : '—'}</span>
              <span className="stat-label">Total music</span>
            </div>
            <div className="stat-divider" />
            <div className="stat">
              <span className="stat-value">{avgBpm ? `${avgBpm}` : '—'}</span>
              <span className="stat-label">Avg BPM</span>
            </div>
          </div>
        </section>

        <div className="workspace">
          <section className="panel panel-import">
            <div className="panel-head">
              <div>
                <p className="panel-step">01 / Import</p>
                <h2 className="panel-title">Your tracks</h2>
                <p className="panel-sub">Drop audio files or browse. MP3, WAV, M4A, FLAC, OGG & more.</p>
              </div>
              {tracks.length > 0 && (
                <button className="btn-ghost" onClick={clearAll} type="button">Clear all</button>
              )}
            </div>

            <div
              className={`dropzone ${dragOver ? 'dropzone-active' : ''}`}
              onDragEnter={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={(e) => { e.preventDefault(); setDragOver(false); }}
              onDrop={onDrop}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click(); }}
              role="button"
              tabIndex={0}
              aria-label="Drop audio files here or click to browse"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPT}
                multiple
                onChange={onFileChange}
                hidden
              />
              <div className="dropzone-icon">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M12 16V4m0 0 4 4m-4-4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                  <path d="M4 20h16" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
                </svg>
              </div>
              <div className="dropzone-text">
                <span className="dropzone-main">Drop your music here</span>
                <span className="dropzone-sub">or click to browse your files</span>
              </div>
              <span className="dropzone-badge">Multi-file</span>
            </div>

            {tracks.length > 0 && (
              <ul className="track-list">
                {tracks.map((track, index) => (
                  <li key={track.id} className={`track-row track-${track.status}`}>
                    <div className="track-index">
                      <span className="track-index-num">{String(index + 1).padStart(2, '0')}</span>
                      <span className="track-color" style={{ background: makeIdColor(track.id) }} />
                    </div>
                    <div className="track-info">
                      <div className="track-name" title={track.name}>{track.name}</div>
                      <div className="track-meta">
                        {track.status === 'ready' && track.analysis ? (
                          <>
                            <span className="meta-pill">{Math.round(track.analysis.bpm)} BPM</span>
                            <span className="meta-pill" title="Beat-grid analysis confidence">
                              Grid {Math.round(track.analysis.beatMap.confidence * 100)}%
                            </span>
                            <span className="meta-pill meta-key" title={`Detected key confidence ${Math.round(track.analysis.key.confidence * 100)}% · Camelot ${track.analysis.key.camelot}`}>
                              {track.analysis.key.name} · {track.analysis.key.camelot}
                            </span>
                            <span className="meta-pill">{formatTime(track.analysis.duration)}</span>
                            <span className="meta-pill meta-mood">{track.analysis.mood}</span>
                            <span className="meta-pill">Drop {formatTime(track.analysis.beatMap.dropAt)}</span>
                            <span className="meta-pill meta-energy">
                              <span className="energy-bar"><span className="energy-fill" style={{ width: `${Math.round(track.analysis.energy * 100)}%` }} /></span>
                              {Math.round(track.analysis.energy * 100)}%
                            </span>
                          </>
                        ) : track.status === 'error' ? (
                          <span className="meta-error">{track.error || 'Error'}</span>
                        ) : (
                          <span className="meta-pending">
                            <span className="dot-pulse" />
                            {track.status === 'decoding' ? 'Decoding audio…' : track.status === 'analyzing' ? 'Analyzing beats…' : 'Queued'}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="track-actions">
                      <button className="icon-btn" type="button" onClick={() => moveTrack(track.id, -1)} disabled={index === 0} aria-label="Move up" title="Move up">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M18 15l-6-6-6 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                      </button>
                      <button className="icon-btn" type="button" onClick={() => moveTrack(track.id, 1)} disabled={index === tracks.length - 1} aria-label="Move down" title="Move down">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                      </button>
                      <button className="icon-btn icon-btn-danger" type="button" onClick={() => removeTrack(track.id)} aria-label="Remove track" title="Remove">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {readyTracks.length >= 2 && (
              <div className="key-recommendation">
                <div className="key-recommendation-copy">
                  <strong>Harmonic compatibility suggestion</strong>
                  <span>
                    Best group: {suggestedTracks.length}/{readyTracks.length} tracks ·{' '}
                    {[...new Map(suggestedTracks.map((track) => {
                      const key = track.analysis!.key;
                      return [`${key.root}-${key.mode}`, `${key.name} (${key.camelot})`] as const;
                    })).values()].join(' + ') || 'No confident key group'}
                  </span>
                  <small>Same key, relative major/minor, or neighboring Camelot keys · average key confidence {suggestedKeyConfidence}%. Keys are never transposed.</small>
                  {lowConfidenceSuggestedCount > 0 && (
                    <small className="key-confidence-warning">
                      {lowConfidenceSuggestedCount} suggested key estimate{lowConfidenceSuggestedCount === 1 ? ' is' : 's are'} below 15% confidence. This group is tentative; verify the detected keys before filtering.
                    </small>
                  )}
                  {suggestedTracks.length < 2 && (
                    <small>
                      {suggestedTracks.length === 0
                        ? 'Key confidence is too low to recommend a group; check the detected keys before filtering.'
                        : 'No compatible pair was found; add a track with a matching, relative, or neighboring key.'}
                    </small>
                  )}
                </div>
                <label className="key-recommendation-toggle">
                  <input
                    type="checkbox"
                    checked={compatibleOnly}
                    disabled={suggestedTracks.length < 2}
                    onChange={(event) => setCompatibleOnly(event.target.checked)}
                  />
                  <span>Mix suggested tracks only</span>
                </label>
              </div>
            )}

            {tracks.length === 0 && (
              <div className="empty-hint">
                <div className="empty-notes" aria-hidden="true">
                  <span>♪</span><span>♫</span><span>♩</span>
                </div>
                <p>Your setlist is empty. Import a few tracks to get started.</p>
              </div>
            )}
          </section>

          <section className="panel panel-settings">
            <div className="panel-head">
              <div>
                <p className="panel-step">02 / Mix style</p>
                <h2 className="panel-title">Craft your vibe</h2>
                <p className="panel-sub">Choose how MixBuddy blends your tracks.</p>
              </div>
            </div>

            <div className="settings-grid">
              <label className="field">
                <span className="field-label">Mix style</span>
                <div className="style-pills">
                  {STYLES.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`style-pill ${settings.style === s.id ? 'active' : ''}`}
                      onClick={() => setSettings((p) => ({ ...p, style: s.id }))}
                    >
                      <span className="style-pill-name">{s.name}</span>
                      <span className="style-pill-desc">{s.desc}</span>
                    </button>
                  ))}
                </div>
              </label>

              <div className="field-row-2">
                <label className="field">
                  <span className="field-label">Transition length</span>
                  <div className="mini-pills">
                    {([
                      [4, '4 beats'],
                      [8, '8 beats'],
                      [16, '16 beats'],
                      [32, '32 beats'],
                      [64, '64 beats'],
                      [128, '128 beats'],
                    ] as const).map(([beats, name]) => (
                      <button
                        key={beats}
                        type="button"
                        className={`mini-pill ${settings.transition === beats ? 'active' : ''}`}
                        onClick={() => setSettings((p) => ({ ...p, transition: beats }))}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                  <p className="duration-help">Long blends may select fewer tracks to keep the mix at two decks max.</p>
                </label>
              </div>

              <label className="field">
                <div className="field-row">
                  <span className="field-label">Target length</span>
                  <span className="field-value">{settings.targetMinutes} min</span>
                </div>
                <input
                  type="range"
                  min={3}
                  max={30}
                  value={settings.targetMinutes}
                  onChange={(e) => setSettings((p) => ({ ...p, targetMinutes: Number(e.target.value) }))}
                  className="range"
                />
                <div className="range-scale"><span>3 min</span><span>30 min</span></div>
                <p className="duration-help">Beat-aligned phrases are looped when needed to meet the target duration.</p>
              </label>

              <div className="field-row-2">
                <label className="field">
                  <div className="field-row">
                    <span className="field-label">Intro</span>
                    <span className="field-value">{settings.introSeconds}s</span>
                  </div>
                  <input
                    type="range" min={0} max={30} value={settings.introSeconds}
                    onChange={(e) => setSettings((p) => ({ ...p, introSeconds: Number(e.target.value) }))}
                    className="range"
                  />
                </label>
                <label className="field">
                  <div className="field-row">
                    <span className="field-label">Outro</span>
                    <span className="field-value">{settings.outroSeconds}s</span>
                  </div>
                  <input
                    type="range" min={0} max={40} value={settings.outroSeconds}
                    onChange={(e) => setSettings((p) => ({ ...p, outroSeconds: Number(e.target.value) }))}
                    className="range"
                  />
                </label>
              </div>
            </div>

            <div className="generate-box">
              <button
                type="button"
                className={`btn-generate ${isRendering ? 'is-working' : ''}`}
                onClick={handleGenerate}
                disabled={isRendering || analyzing || mixTracks.length < 2}
              >
                <span className="btn-generate-glow" />
                <span className="btn-generate-inner">
                  {isRendering ? (
                    <>
                      <span className="spinner" />
                      {renderProgress < 0.7 ? 'Mixing your tracks' : 'Mastering MP3'}… {Math.round(renderProgress * 100)}%
                    </>
                  ) : analyzing ? (
                    <>
                      <span className="spinner" />
                      Analyzing tracks…
                    </>
                  ) : (
                    <>
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13 3 4 14h7l-1 7 9-11h-7l1-7Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/></svg>
                      {versions.length ? 'Generate another version' : 'Generate DJ Mix'}
                    </>
                  )}
                </span>
              </button>
              <p className="generate-note">
                {mixTracks.length < 2
                  ? compatibleOnly
                    ? 'The suggested key-compatible set needs at least 2 tracks.'
                    : 'Add at least 2 tracks to generate a mix.'
                  : versions.length
                    ? `${versions.length} version${versions.length === 1 ? '' : 's'} saved · generate again for a different track order and phrase selection.`
                    : `Ready to mix ${mixTracks.length} tracks with original-key phrasing and beat-locked transitions.`}
              </p>
            </div>
          </section>
        </div>

        <section className="panel panel-result">
          <div className="panel-head">
            <div>
              <p className="panel-step">03 / Your mix</p>
              <h2 className="panel-title">The final set</h2>
              <p className="panel-sub">
                {plan
                  ? `Version ${activeVersion?.number} · ${plan.layerCount} tracks · ${plan.events.length} cues · ${plan.transitionBeats}-beat transitions · ${plan.layers.filter((layer) => layer.looped).length} looped decks · ${formatTime(plan.totalDuration)} · ${plan.targetBpm} BPM · beat error ${plan.beatLockErrorPercent.toFixed(2)}%`
                  : 'Your generated mix will appear here.'}
              </p>
            </div>
            {mixUrl && (
              <button className="btn-secondary" type="button" onClick={downloadMix}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 19h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                Download MP3
              </button>
            )}
          </div>

          {plan && plan.layers.length > 0 ? (
            <div className="result-body">
              {versions.length > 0 && (
                <div className="version-picker" aria-label="Saved mix versions">
                  <span className="version-picker-label">Versions</span>
                  {versions.map((version) => (
                    <button
                      key={version.id}
                      type="button"
                      className={`version-pill ${activeVersionId === version.id ? 'active' : ''}`}
                      onClick={() => selectVersion(version)}
                      aria-pressed={activeVersionId === version.id}
                    >
                      Version {version.number} <span>{formatTime(version.duration)}</span>
                    </button>
                  ))}
                </div>
              )}
              {plan.layers.some((layer) => layer.looped) && (
                <p className="loop-note" role="status">
                  Short source sections are being reused as beat-locked phrase loops to reach the {formatTime(plan.targetDuration)} target.
                </p>
              )}
              {plan.excludedTrackIds.length > 0 && (
                <p className="sync-note" role="status">
                  {plan.excludedTrackIds.length} track{plan.excludedTrackIds.length === 1 ? '' : 's'} omitted because their BPM falls outside the common ±8% pitch-fader sync range.
                </p>
              )}
              {plan.transitionExcludedTrackIds.length > 0 && (
                <p className="sync-note" role="status">
                  {plan.transitionExcludedTrackIds.length} track{plan.transitionExcludedTrackIds.length === 1 ? '' : 's'} left out so the {plan.transitionBeats}-beat blends can finish before the next deck enters.
                </p>
              )}
              {plan.beatLockErrorPercent > 0.05 && (
                <p className="sync-note sync-note-warning" role="status">
                  Some included BPMs cannot be locked to one shared tempo within ±8% without stronger pitch changes. Add tracks with closer BPMs for tighter sync.
                </p>
              )}
              <SetMap plan={plan} playhead={playhead} />
              <div className="timeline">
                <div className="timeline-caption">
                  <span>Deck lanes · overlap only during selected EQ transitions</span>
                  <span className="timeline-eq-key"><b>Equal-power</b> crossfade · <b>EQ bass swap</b> · <b>bar-locked</b></span>
                </div>
                <LayerTimeline
                  tracks={tracks}
                  layers={plan.layers}
                  totalDuration={plan.totalDuration}
                  playhead={playhead}
                />
              </div>

              <div className="mix-legend">
                {tracks.filter((t) => plan.layers.some((l) => l.trackId === t.id)).map((t) => {
                  const plays = plan.layers.filter((l) => l.trackId === t.id).length;
                  return (
                    <div className="legend-item" key={`${t.id}-l`}>
                      <span className="legend-dot" style={{ background: makeIdColor(t.id) }} />
                      <span className="legend-name">{t.name}</span>
                      <span className="legend-time">
                        original key · {plays} run{plays > 1 ? 's' : ''}
                        {plan.layers.some((layer) => layer.trackId === t.id && layer.looped) ? ' · phrase loop' : ''}
                      </span>
                    </div>
                  );
                })}
              </div>

              {mixUrl && (
                <div className="player">
                  <button type="button" className="play-btn" onClick={togglePlay} aria-label={isPlaying ? 'Pause' : 'Play'}>
                    {isPlaying ? (
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="3.2" height="14" rx="1"/><rect x="14.8" y="5" width="3.2" height="14" rx="1"/></svg>
                    ) : (
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13l11-6.5L7 5.5Z"/></svg>
                    )}
                  </button>
                  <div className="player-body">
                    <div className="player-top">
                      <span className="player-title">MixBuddy · Version {activeVersion?.number}</span>
                      <span className="player-time">{formatTime(playhead)} <span className="player-time-dim">/ {formatTime(duration || plan.totalDuration)}</span></span>
                    </div>
                    <input
                      type="range"
                      className="range range-seek"
                      min={0}
                      max={duration || plan.totalDuration || 0}
                      step={0.1}
                      value={Math.min(playhead, duration || plan.totalDuration || 0)}
                      onChange={onSeek}
                    />
                  </div>
                  <audio
                    key={activeVersion?.id}
                    ref={audioRef}
                    src={mixUrl}
                    onTimeUpdate={onTimeUpdate}
                    onLoadedMetadata={onTimeUpdate}
                    onEnded={() => setIsPlaying(false)}
                    onPause={() => setIsPlaying(false)}
                    onPlay={() => setIsPlaying(true)}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="result-empty">
              <div className="result-empty-visual" aria-hidden="true">
                <div className="eq">
                  {Array.from({ length: 24 }).map((_, i) => (
                    <span key={i} className="eq-bar" style={{ animationDelay: `${i * 0.06}s`, height: `${20 + (Math.sin(i * 0.7) + 1) * 25}px` }} />
                  ))}
                </div>
              </div>
              <p className="result-empty-title">No mix yet</p>
              <p className="result-empty-text">Import your tracks, pick a vibe, and hit <strong>Generate DJ Mix</strong>. MixBuddy keeps original keys, locks phrase transitions to the beat grid, and loops sections when needed to meet the target length.</p>
            </div>
          )}
        </section>

        <section className="panel panel-vocal-remover">
          <div className="panel-head">
            <div>
              <p className="panel-step">04 / Optional stem processing</p>
              <h2 className="panel-title">Vocal remover</h2>
              <p className="panel-sub">Create an instrumental or acapella from one imported track or the selected finished mix.</p>
            </div>
          </div>

          <div className="vocal-targets" role="group" aria-label="Choose audio for vocal removal">
            <button
              type="button"
              className={`vocal-target ${vocalTarget === 'track' ? 'active' : ''}`}
              aria-pressed={vocalTarget === 'track'}
              disabled={isRemovingVocals || readyTracks.length === 0}
              onClick={() => setVocalTarget('track')}
            >
              <strong>Imported track</strong>
              <small>Separate one source track</small>
            </button>
            <button
              type="button"
              className={`vocal-target ${vocalTarget === 'mix' ? 'active' : ''}`}
              aria-pressed={vocalTarget === 'mix'}
              disabled={isRemovingVocals || !mixUrl}
              onClick={() => setVocalTarget('mix')}
            >
              <strong>Finished mix</strong>
              <small>{activeVersion ? `Version ${activeVersion.number}` : 'Generate a mix first'}</small>
            </button>
          </div>

          <div className="vocal-targets vocal-mode-targets" role="group" aria-label="Choose export type">
            <button
              type="button"
              className={`vocal-target ${vocalOutputMode === 'instrumental' ? 'active' : ''}`}
              aria-pressed={vocalOutputMode === 'instrumental'}
              disabled={isRemovingVocals}
              onClick={() => setVocalOutputMode('instrumental')}
            >
              <strong>Instrumental</strong>
              <small>Remove vocals, keep music</small>
            </button>
            <button
              type="button"
              className={`vocal-target ${vocalOutputMode === 'vocals' ? 'active' : ''}`}
              aria-pressed={vocalOutputMode === 'vocals'}
              disabled={isRemovingVocals}
              onClick={() => setVocalOutputMode('vocals')}
            >
              <strong>Acapella</strong>
              <small>Export vocals only</small>
            </button>
          </div>

          <div className="vocal-actions">
            {vocalTarget === 'track' && (
              <label className="field vocal-track-select">
                <span className="field-label">Source track</span>
                <select
                  className="vocal-select"
                  value={selectedVocalTrack?.id ?? ''}
                  disabled={isRemovingVocals || readyTracks.length === 0}
                  onChange={(event) => setVocalTrackId(event.target.value)}
                >
                  {readyTracks.map((track) => <option key={track.id} value={track.id}>{track.name}</option>)}
                </select>
              </label>
            )}
            <button
              type="button"
              className={`btn-secondary vocal-run-button ${isRemovingVocals ? 'is-working' : ''}`}
              onClick={() => void handleRemoveVocals()}
              disabled={isRemovingVocals || (vocalTarget === 'track' ? !selectedVocalTrack?.buffer : !mixUrl)}
            >
              {isRemovingVocals ? (
                <>
                  <span className="spinner" />
                  Separating vocals…
                </>
              ) : (vocalOutputMode === 'vocals' ? 'Extract vocals · Export acapella WAV' : 'Remove vocals · Export instrumental WAV')}
            </button>
          </div>

          {vocalCrashNotice && (
            <p className="vocal-crash-notice" role="alert">
              Your browser reloaded during vocal separation. On iPhone/iPad Safari this is an iOS memory limit killing the tab, not a problem with your audio — imported tracks are not saved across a reload, so please re-import them. Vocal removal is much more reliable on a laptop/desktop; if you retry on this device, use a short single track with other tabs closed.
            </p>
          )}
          {isWebKit && !vocalCrashNotice && (
            <p className="vocal-mobile-advisory" role="note">
              iPhone/iPad advisory: iOS limits how much memory a browser tab may use, and HTDemucs can exceed that limit while initializing — causing Safari to reload the page and clear imported tracks. For reliable vocal removal, use a laptop/desktop browser. On this device, close other tabs and try a short single track over Wi-Fi.
            </p>
          )}
          {showMobileMixAdvisory && (
            <p className="vocal-mobile-advisory" role="note">
              Mobile / low-memory advisory: this {formatTime(activeVersion?.duration ?? 0)} mix can use substantial memory on phones. Use Wi-Fi, close other tabs, and keep this tab in the foreground; for long mixes a higher-memory device or a shorter single track is more reliable.
            </p>
          )}

          <p className="vocal-privacy-note">
            HTDemucs runs locally in a background worker; your audio is never uploaded. First use downloads the ~172 MB model and browser runtime; after that the model is cached on this device and reused between runs. WebGPU is preferred when available; CPU processing can take longer, and on phones the idle worker is released to free memory.
          </p>

          {isRemovingVocals && (
            <div className="vocal-progress" role="status" aria-live="polite">
              <div className="vocal-progress-track"><span style={{ width: `${Math.max(3, vocalProgress * 100)}%` }} /></div>
              <span>{vocalMessage}</span>
            </div>
          )}
          {!isRemovingVocals && vocalMessage && (
            <p className={`vocal-status ${vocalOutput ? 'vocal-status-ready' : 'vocal-status-error'}`} role="status">
              {vocalMessage}
            </p>
          )}

          {vocalOutput && (
            <div className="vocal-output">
              <div className="vocal-output-copy">
                <strong>{vocalOutput.mode === 'vocals' ? 'Acapella ready' : 'Instrumental ready'}</strong>
                <span>{vocalOutput.sourceName} ┬À {formatTime(vocalOutput.duration)} ┬À WAV</span>
              </div>
              <audio className="vocal-preview" controls preload="none" src={vocalOutput.url}>
                Your browser does not support audio playback.
              </audio>
              <div className="vocal-output-actions">
                {vocalOutput.target === 'track' && (
                  <button type="button" className="btn-secondary" onClick={() => void addInstrumentalToTracks()}>
                    Add {vocalOutput.mode === 'vocals' ? 'acapella' : 'instrumental'} to tracks
                  </button>
                )}
                <button type="button" className="btn-secondary" onClick={downloadInstrumental}>
                  Download {vocalOutput.mode === 'vocals' ? 'acapella' : 'instrumental'} WAV
                </button>
              </div>
            </div>
          )}
          <p className="vocal-caveat">The original track or mix is unchanged. Long mixes can use substantial device memory; AI separation can leave faint vocal artifacts or affect instruments that overlap the vocal range.</p>
        </section>

        <section className="panel panel-mashup">
          <div className="panel-head">
            <div>
              <p className="panel-step">05 / Section-block mashup</p>
              <h2 className="panel-title">Build your own mashup</h2>
              <p className="panel-sub">LinkSeg finds whole sections &mdash; intro, verse, chorus, bridge, outro &mdash; and gives you the intact regions as blocks. Stack up to four parallel decks, set each block's own join, level and volume curve, and play your custom mashup in real time. No stems, no slicing, no uploads.</p>
              <p className="mashup-ai-attribution">
                Local section AI: <a href="https://github.com/morgan76/LinkSeg" target="_blank" rel="noreferrer">LinkSeg</a> · M. Buisson, B. McFee &amp; S. Essid · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC-BY 4.0</a>
              </p>
            </div>
            {readyTracks.length > 0 && (
              <div className="mashup-select-actions">
                <button type="button" className="btn-ghost" onClick={selectAllMashupTracks}>Select all</button>
                <button type="button" className="btn-ghost" onClick={clearMashupSelection}>Clear</button>
              </div>
            )}
          </div>

          {readyTracks.length === 0 ? (
            <div className="empty-hint">
              <div className="empty-notes" aria-hidden="true"><span>♪</span><span>♫</span><span>♩</span></div>
              <p>Import at least two tracks above to start building a mashup.</p>
            </div>
          ) : (
            <>
              <div className="field">
                <div className="field-row">
                  <span className="field-label">Tracks to analyze &amp; use</span>
                  <span className="field-value">{mashupTrackIds.length}/{readyTracks.length} · {analyzedTrackCount} labeled</span>
                </div>
                <div className="mashup-track-grid">
                  {readyTracks.map((track) => {
                    const active = mashupTrackIds.includes(track.id);
                    const a = track.analysis;
                    return (
                      <button
                        key={track.id}
                        type="button"
                        className={`mashup-track-chip ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        onClick={() => toggleMashupTrack(track.id)}
                      >
                        <span className="mashup-chip-dot" style={{ background: makeIdColor(track.id) }} />
                        <span className="mashup-chip-text">
                          <strong>{track.name}</strong>
                          <small>{a ? `${Math.round(a.bpm)} BPM · ${a.mood} · ${a.key.camelot}` : 'Analyzing…'} · {track.sections?.length ?? 0} sections</small>
                        </span>
                        <span className="mashup-chip-check" aria-hidden="true">{active ? '✓' : ''}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="block-analyze-bar">
                <button
                  type="button"
                  className={`btn-secondary ${isAnalyzingSections ? 'is-working' : ''}`}
                  onClick={() => void handleAnalyzeSections(false)}
                  disabled={isAnalyzingSections || !mashupTrackIds.length}
                >
                  {isAnalyzingSections ? (
                    <>
                      <span className="spinner" />
                      {sectionMessage || 'Analyzing sections…'} {Math.round(sectionProgress * 100)}%
                    </>
                  ) : analyzedTrackCount < mashupTrackIds.length
                    ? 'Analyze sections with LinkSeg'
                    : 'Analyze newly selected tracks'}
                </button>
                {analyzedTrackCount > 0 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => void handleAnalyzeSections(true)}
                    disabled={isAnalyzingSections || !mashupTrackIds.length}
                  >
                    Re-analyze selected
                  </button>
                )}
                <span>
                  {isAnalyzingSections
                    ? 'Running locally on this device…'
                    : sectionBlocks.length
                      ? `${sectionBlocks.length} whole section${sectionBlocks.length === 1 ? '' : 's'} ready to arrange.`
                      : 'LinkSeg labels whole regions locally; every inserted section is beatmapped to one tempo with its original key intact.'}
                </span>
              </div>

              {sectionBlocks.length === 0 ? (
                <div className="empty-hint block-empty">
                  <div className="empty-notes" aria-hidden="true"><span>♪</span><span>♫</span><span>♩</span></div>
                  <p>{isAnalyzingSections
                    ? 'Labeling whole sections with LinkSeg…'
                    : 'Run LinkSeg section analysis above to turn your tracks into playable whole-region blocks.'}</p>
                </div>
              ) : (
                <>
                  <div className="block-library">
                    <div className="block-section-head">
                      <div>
                        <p className="panel-step">01 / Section blocks</p>
                        <h3 className="block-section-title">Whole regions from your tracks</h3>
                        <p className="block-section-help">Press ▶ to audition an intact region, pick any deck for that block, then add it to your mashup.</p>
                      </div>
                      <span className="block-count">{sectionBlocks.length} blocks</span>
                    </div>
                    <div className="block-target-row">
                      <span className="field-label">Add blocks to</span>
                      <div className="deck-target-pills">
                        {validDecks.map((deck) => (
                          <button
                            key={deck.id}
                            type="button"
                            className={`deck-target-pill ${activeDeck?.id === deck.id ? 'active' : ''}`}
                            onClick={() => setActiveDeckId(deck.id)}
                          >
                            {deck.name}
                            <small>{deck.blocks.length} block{deck.blocks.length === 1 ? '' : 's'}</small>
                          </button>
                        ))}
                      </div>
                      <button type="button" className="btn-ghost" onClick={handleAddDeck} disabled={decks.length >= MAX_DECKS}>
                        + Add deck
                      </button>
                    </div>
                    <div className="block-filter-row">
                      <button
                        type="button"
                        className={`mini-pill ${blockLibraryFilter === 'all' ? 'active' : ''}`}
                        onClick={() => setBlockLibraryFilter('all')}
                      >
                        All tracks
                      </button>
                      {selectedMashupTracks.map((track) => (
                        <button
                          key={track.id}
                          type="button"
                          className={`mini-pill ${blockLibraryFilter === track.id ? 'active' : ''}`}
                          onClick={() => setBlockLibraryFilter(track.id)}
                        >
                          <span className="legend-dot" style={{ background: makeIdColor(track.id) }} />
                          {track.name}
                        </button>
                      ))}
                    </div>
                    <div className="block-grid">
                      {filteredSectionBlocks.map((block) => {
                        const previewKey = `${block.id}:${block.start}`;
                        const auditioning = auditioningBlockId === previewKey;
                        return (
                          <div className="block-card" key={block.id} style={{ '--block-color': block.color } as React.CSSProperties}>
                            <div className="block-card-top">
                              <span className="block-label">{block.label}</span>
                              <span className="block-meta">{formatTime(block.duration)}</span>
                            </div>
                            <strong className="block-track" title={block.trackName}>{block.trackName}</strong>
                            <small className="block-detail">
                              {formatTime(block.start)}–{formatTime(block.end)} · {Math.round(block.bpm)} BPM
                              {targetBpm && block.bpm && Math.abs(block.bpm - targetBpm) > 0.1 && ` → ${targetBpm} BPM`}
                              {' · '}{block.keyCamelot}
                            </small>
                            <div className="block-card-actions">
                              <select
                                className="block-deck-select"
                                aria-label={`Destination deck for ${block.label} of ${block.trackName}`}
                                value={activeDeck?.id ?? ''}
                                onChange={(event) => setActiveDeckId(event.target.value)}
                              >
                                {validDecks.map((deck) => (
                                  <option key={deck.id} value={deck.id}>{deck.name}</option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className={`block-audition ${auditioning ? 'active' : ''}`}
                                onClick={() => handleAuditionBlock(block)}
                                aria-label={`${auditioning ? 'Stop' : 'Preview'} ${block.label} of ${block.trackName}`}
                              >
                                {auditioning ? '■' : '▶'}
                              </button>
                            </div>
                            <button type="button" className="btn-ghost block-add" onClick={() => handleAddBlock(block)}>
                              + Add to {activeDeck?.name ?? 'deck'}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="block-arrangement">
                    <div className="block-section-head">
                      <div>
                        <p className="panel-step">02 / Multi-deck arrangement</p>
                        <h3 className="block-section-title">Parallel section timeline · real-time playback</h3>
                        <p className="block-section-help">
                          {totalBlockCount
                            ? `${totalBlockCount} block${totalBlockCount === 1 ? '' : 's'} on ${validDecks.filter((deck) => deck.blocks.length).length} deck${validDecks.filter((deck) => deck.blocks.length).length === 1 ? '' : 's'} · ${formatTime(arrangement.totalDuration)} · ${targetBpm ? `${targetBpm} BPM shared tempo, original keys.` : 'original tempos, original keys.'}`
                            : 'Add blocks above to start composing your mashup.'}
                        </p>
                      </div>
                      <div className="mashup-select-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={handleAddDeck}
                          disabled={decks.length >= MAX_DECKS}
                        >
                          + Add deck
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => applyDecks(decks.map((deck) => ({ ...deck, blocks: [] })))}
                          disabled={!totalBlockCount}
                        >
                          Clear timeline
                        </button>
                      </div>
                    </div>

                    <div className="block-default-row">
                      <span className="field-label">Default join for new blocks</span>
                      <div className="mini-pills">
                        {JOIN_OPTIONS.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            className={`mini-pill ${defaultJoin === option.id ? 'active' : ''}`}
                            title={option.desc}
                            onClick={() => setDefaultJoin(option.id)}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                      <span className="block-crossfade-help">Entry fade only — blocks on a deck always run gapless with no overlap.</span>
                    </div>

                    <div className="block-beatmap-row">
                      <label className="beatmap-toggle">
                        <input
                          type="checkbox"
                          checked={beatmapEnabled}
                          onChange={(event) => {
                            invalidateBeatmapOutput();
                            setBeatmapEnabled(event.target.checked);
                          }}
                        />
                        Beatmapped to one tempo
                      </label>
                      {beatmapEnabled && (
                        <>
                          <div className="mini-pills">
                            <button
                              type="button"
                              className={`mini-pill ${useAutoTargetBpm ? 'active' : ''}`}
                              onClick={() => {
                                invalidateBeatmapOutput();
                                setUseAutoTargetBpm(true);
                              }}
                            >
                              Auto ({autoTargetBpm} BPM)
                            </button>
                            <button
                              type="button"
                              className={`mini-pill ${!useAutoTargetBpm ? 'active' : ''}`}
                              onClick={() => {
                                invalidateBeatmapOutput();
                                setUseAutoTargetBpm(false);
                              }}
                            >
                              Custom BPM
                            </button>
                          </div>
                          {!useAutoTargetBpm && (
                            <label className="beatmap-bpm-input">
                              Target
                              <input
                                type="number"
                                min={60}
                                max={180}
                                step={0.5}
                                value={customTargetBpm}
                                onChange={(event) => {
                                  invalidateBeatmapOutput();
                                  setCustomTargetBpm(clamp(Number(event.target.value) || 120, 60, 180));
                                }}
                              />
                              BPM
                            </label>
                          )}
                          <span className="block-crossfade-help">
                            Every section played on any deck is time-stretched to {targetBpm} BPM with its original key preserved.
                          </span>
                        </>
                      )}
                      <label className="beatmap-toggle metronome-toggle" title="Tick-tock metronome during live playback only — never included in MP3 export">
                        <input
                          type="checkbox"
                          checked={metronomeEnabled}
                          onChange={(event) => setMetronomeEnabled(event.target.checked)}
                        />
                        Metronome (tick-tock{metronomeEnabled ? ` · ${Math.round(metronomeBpm)} BPM` : ''})
                        <small className="metronome-note">live only · not in export</small>
                      </label>
                    </div>

                    {isPreparingBeatmap && (
                      <div className="beatmap-progress">
                        Beatmapping sections to {targetBpm ?? 'their original'} BPM… {Math.round(beatmapProgress * 100)}%
                      </div>
                    )}

                    {totalBlockCount > 0 && (
                      <div
                        className="block-timeline"
                        role="presentation"
                        onPointerMove={handleTimelinePointerMove}
                        onPointerUp={handleTimelinePointerUp}
                        onPointerCancel={handleTimelinePointerCancel}
                        onClick={(event) => {
                          if (suppressTimelineClickRef.current) {
                            suppressTimelineClickRef.current = false;
                            return;
                          }
                          const rect = event.currentTarget.getBoundingClientRect();
                          const ratio = (event.clientX - rect.left) / Math.max(1, rect.width);
                          handleSeekBlocks(Math.max(0, Math.min(1, ratio)) * arrangement.totalDuration);
                        }}
                      >
                        <div className="block-timeline-head">
                          <span>Drag to magnet blocks back-to-back · Ctrl + drag to copy · click to seek</span>
                          {dragReadout && <strong className="timeline-drag-readout">{dragReadout}</strong>}
                        </div>
                        <div className="block-timeline-lanes">
                          {validDecks.map((deck, laneIndex) => {
                            const clips = arrangement.clips.filter((clip) => clip.deckId === deck.id);
                            return (
                              <div className="block-timeline-lane" data-deck-id={deck.id} key={deck.id}>
                                <span className="block-lane-name">{deck.name}</span>
                                {clips.map((clip) => {
                                  const left = arrangement.totalDuration > 0
                                    ? clip.startAt / arrangement.totalDuration * 100 : 0;
                                  const width = arrangement.totalDuration > 0
                                    ? (clip.endAt - clip.startAt) / arrangement.totalDuration * 100 : 0;
                                  const avgLevel = clip.entry.envelope.reduce((sum, v) => sum + v, 0)
                                    / Math.max(1, clip.entry.envelope.length);
                                  return (
                                    <div
                                      key={clip.entry.instanceId}
                                      className="block-timeline-seg"
                                      onPointerDown={(event) => handleTimelinePointerDown(event, clip)}
                                      style={{ left: `${left}%`, width: `${width}%`, background: clip.entry.block.color, opacity: 0.35 + avgLevel * 0.65 }}
                                      title={`${deck.name} · ${clip.entry.block.label} · ${clip.entry.block.trackName} · starts ${formatTime(clip.startAt)} · drag to magnet back-to-back · Ctrl+drag to copy`}
                                    >
                                      {width > 7 && <span>{clip.entry.block.label}</span>}
                                    </div>
                                  );
                                })}
                                {laneIndex === 0 && <div className="block-timeline-lane-hint" />}
                              </div>
                            );
                          })}
                        </div>
                        <div
                          className="block-timeline-playhead"
                          style={{ left: `${arrangement.totalDuration > 0 ? Math.min(100, blockPlayhead / arrangement.totalDuration * 100) : 0}%` }}
                        />
                      </div>
                    )}

                    <div className="deck-grid">
                      {validDecks.map((deck) => {
                        const deckClips = arrangement.clips.filter((clip) => clip.deckId === deck.id);
                        return (
                          <div
                            className={`deck-card ${activeDeck?.id === deck.id ? 'active' : ''}`}
                            key={deck.id}
                            onClick={() => setActiveDeckId(deck.id)}
                          >
                            <div className="deck-card-head">
                              <div className="deck-title">
                                <span className="deck-badge">{deck.name}</span>
                                <small>{deck.blocks.length} block{deck.blocks.length === 1 ? '' : 's'}</small>
                                {activeDeck?.id === deck.id && <small className="deck-active-tag">Adding here</small>}
                              </div>
                              <div className="deck-head-actions">
                                {deckClips.length > 0 && (
                                  <button
                                    type="button"
                                    className="btn-ghost seq-btn"
                                    title="Align this deck's start to where the other decks finish"
                                    onClick={(event) => { event.stopPropagation(); handleAlignDeckToEnd(deck.id); }}
                                  >
                                    Chain
                                  </button>
                                )}
                                {decks.length > 1 && (
                                  <button
                                    type="button"
                                    className="btn-ghost seq-btn"
                                    title="Remove deck"
                                    onClick={(event) => { event.stopPropagation(); handleRemoveDeck(deck.id); }}
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="deck-offset-row">
                              <span className="deck-offset-readout">Deck start {formatTime(deck.startAt)}</span>
                              <span>Drag blocks on the timeline to magnet them back-to-back · 0 s plays together</span>
                            </div>

                            {deck.blocks.length === 0 ? (
                              <p className="deck-empty">Choose {deck.name} in &ldquo;Add blocks to&rdquo; above (or click this card), then add section blocks to layer it in.</p>
                            ) : (
                              <div className="sequence-list">
                                {deck.blocks.map((entry, index) => {
                                  const clip = deckClips.find((item) => item.entry.instanceId === entry.instanceId);
                                  return (
                                    <div
                                      className={`sequence-row deck-block-row ${activeClip?.entry.instanceId === entry.instanceId ? 'active' : ''}`}
                                      key={entry.instanceId}
                                      style={{ '--block-color': entry.block.color } as React.CSSProperties}
                                    >
                                      <div className="sequence-info">
                                        <div className="deck-block-title">
                                          <span className="sequence-index">{index + 1}</span>
                                          <span className="legend-dot" style={{ background: entry.block.color }} />
                                          <strong>{entry.block.label} · {entry.block.trackName}</strong>
                                        </div>
                                        <small>
                                          Source {formatTime(entry.block.start)}–{formatTime(entry.block.end)} · {formatTime(entry.block.duration)}
                                          {clip ? ` · plays ${formatTime(clip.startAt)}–${formatTime(clip.endAt)}` : ''}
                                        </small>
                                        <div className="deck-block-controls" onClick={(event) => event.stopPropagation()}>
                                          {validDecks.length > 1 && (
                                            <label className="deck-control" title="Move this block to another deck">
                                              Deck
                                              <select
                                                value={deck.id}
                                                onChange={(event) => handleMoveBlockToDeck(deck.id, entry.instanceId, event.target.value)}
                                              >
                                                {validDecks.map((option) => (
                                                  <option key={option.id} value={option.id}>{option.name}</option>
                                                ))}
                                              </select>
                                            </label>
                                          )}
                                          <label className="deck-control" title="Entry fade at the start of this block (never overlaps the previous block)">
                                            Join
                                            <select
                                              value={entry.join}
                                              onChange={(event) => handleUpdateDeckBlock(deck.id, entry.instanceId, { join: event.target.value as JoinId })}
                                            >
                                              {JOIN_OPTIONS.map((option) => (
                                                <option key={option.id} value={option.id}>{option.label}</option>
                                              ))}
                                            </select>
                                          </label>
                                          <div className="curve-presets" title="Volume curve presets (live). Auto mix levels simultaneous blocks to 100% combined; draw the curve to override manually.">
                                            {VOLUME_CURVES.filter((option) => option.id !== 'custom').map((option) => (
                                              <button
                                                key={option.id}
                                                type="button"
                                                className={`mini-pill ${entry.curve === option.id ? 'active' : ''}`}
                                                onClick={() => handleUpdateDeckBlock(deck.id, entry.instanceId, {
                                                  curve: option.id,
                                                  envelope: makeEnvelope(option.id),
                                                })}
                                              >
                                                {option.label}
                                              </button>
                                            ))}
                                          </div>
                                        </div>
                                        <div className="deck-block-curve" onClick={(event) => event.stopPropagation()}>
                                          <VolumeCurveEditor
                                            envelope={clip?.entry.envelope ?? entry.envelope}
                                            color={entry.block.color}
                                            label={`${entry.block.label} of ${entry.block.trackName}`}
                                            playheadRatio={clip && blockPlayhead >= clip.startAt && blockPlayhead <= clip.endAt
                                              ? (blockPlayhead - clip.startAt) / Math.max(0.001, clip.duration)
                                              : null}
                                            onChange={(envelope) => handleUpdateDeckBlock(deck.id, entry.instanceId, {
                                              envelope,
                                              curve: 'custom',
                                            })}
                                          />
                                        </div>
                                      </div>
                                      <div className="sequence-actions">
                                        <button type="button" className="btn-ghost seq-btn" onClick={() => handleMoveDeckBlock(deck.id, index, -1)} disabled={index === 0} aria-label="Move block earlier">↑</button>
                                        <button type="button" className="btn-ghost seq-btn" onClick={() => handleMoveDeckBlock(deck.id, index, 1)} disabled={index === deck.blocks.length - 1} aria-label="Move block later">↓</button>
                                        <button type="button" className="btn-ghost seq-btn" onClick={() => handleRemoveDeckBlock(deck.id, entry.instanceId)} aria-label="Remove block">✕</button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {arrangementHints.length > 0 && (
                      <div className="block-transitions" role="status">
                        <strong>Harmonic &amp; tempo heads-up</strong>
                        {arrangementHints.slice(0, 12).map((hint, index) => (
                          <p key={`${hint.label}-${index}`}>{hint.label}: {hint.note}</p>
                        ))}
                      </div>
                    )}

                    {totalBlockCount > 0 && (
                      <>
                        <div className="player block-player">
                          <button type="button" className="play-btn" onClick={() => void handleToggleBlockPlay()} aria-label={isBlockPlaying ? 'Pause' : 'Play'}>
                            {isBlockPlaying ? (
                              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="3.2" height="14" rx="1"/><rect x="14.8" y="5" width="3.2" height="14" rx="1"/></svg>
                            ) : (
                              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13l11-6.5L7 5.5Z"/></svg>
                            )}
                          </button>
                          <button type="button" className="btn-ghost" onClick={stopBlockPlayback} disabled={!isBlockPlaying && blockPlayhead === 0}>Stop</button>
                          <div className="player-body">
                            <div className="player-top">
                              <span className="player-title">
                                {activeClip
                                  ? `${activeClip.entry.block.label} — ${activeClip.entry.block.trackName} · ${arrangement.clips.filter((clip) => clip.startAt <= blockPlayhead && clip.endAt > blockPlayhead).length} deck(s) playing`
                                  : 'Section mashup · Ready to play'}
                              </span>
                              <span className="player-time">
                                {formatTime(blockPlayhead)} <span className="player-time-dim">/ {formatTime(arrangement.totalDuration)}</span>
                              </span>
                            </div>
                            <input
                              type="range"
                              className="range range-seek"
                              min={0}
                              max={arrangement.totalDuration || 0}
                              step={0.1}
                              value={Math.min(blockPlayhead, arrangement.totalDuration || 0)}
                              onChange={(e) => handleSeekBlocks(Number(e.target.value))}
                            />
                          </div>
                        </div>

                        <div className="block-export-row">
                          <button
                            type="button"
                            className={`btn-secondary ${isExportingBlocks ? 'is-working' : ''}`}
                            onClick={() => void handleExportBlocks()}
                            disabled={isExportingBlocks || isPreparingBeatmap}
                          >
                            {isExportingBlocks ? (
                              <>
                                <span className="spinner" />
                                Exporting MP3… {Math.round(exportProgress * 100)}%
                              </>
                            ) : 'Export arrangement as MP3'}
                          </button>
                          {blockExportUrl && (
                            <button type="button" className="btn-ghost" onClick={downloadBlockMashup}>Download MP3</button>
                          )}
                          <span>Live playback prepares each whole section once at the shared tempo; export renders the exact same beatmapped decks offline.</span>
                        </div>
                      </>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </main>

      <footer className="footer">
        <span className="footer-brand"><span className="brand-mark small" aria-hidden="true"><span/><span/><span/></span> MixBuddy</span>
        <span className="footer-note">Made for music lovers. Mixes are crafted locally in your browser.</span>
      </footer>

      {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}
    </div>
  );
}

export default App;