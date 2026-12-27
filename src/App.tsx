import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import { SetMap } from './components/SetMap';
import type { MixPlan, MixSettings, Track } from './types';
import {
  analyzeBuffer,
  audioBufferToMp3,
  buildLayeredMixPlan,
  decodeFile,
  fileDisplayName,
  formatTime,
  makeIdColor,
  renderLayeredMix,
  uid,
} from './lib/audio';
import { suggestCompatibleKeyGroup } from './lib/key';
import {
  buildManualMashupPlan,
  buildMashupPlan,
  chooseMashupStemPair,
  inspectMashupPair,
  makeDefaultManualSlots,
  MASHUP_SAMPLE_BEATS,
  MASHUP_STYLES,
  renderMashupMp3,
  type MashupEditorMode,
  type MashupManualSettings,
  type MashupPlan,
  type MashupSettings,
} from './lib/mashup';
import { analyzeTrackStructures } from './lib/mashupAi';
import {
  disposeVocalRemovalWorker,
  isMobileOrLowMemoryDevice,
  isWebKitBrowser,
  makeTrackStems,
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

type MashupOutput = {
  id: string;
  number: number;
  plan: MashupPlan;
  url: string;
  duration: number;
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

const MASHUP_SECTION_FALLBACKS = ['intro', 'verse', 'chorus', 'bridge', 'instrumental', 'outro'];
const MANUAL_STEM_TOGGLES = [
  { key: 'other', label: 'Other' },
  { key: 'drums', label: 'Drums' },
  { key: 'bass', label: 'Bass' },
  { key: 'vocals', label: 'Guest vocal' },
] as const;

function mashupSectionOptions(track: Track | null, selected: string): string[] {
  const labels = track?.sections?.map((section) => section.label) ?? [];
  return [...new Set([...MASHUP_SECTION_FALLBACKS, ...labels, selected].filter(Boolean))];
}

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

  const [mashupSelection, setMashupSelection] = useState<string[] | null>(null);
  const [mashupSettings, setMashupSettings] = useState<MashupSettings>({ sampleBeats: 32, style: 'energy' });
  const [mashupEditorMode, setMashupEditorMode] = useState<MashupEditorMode>('suggested');
  const [manualMashupSettings, setManualMashupSettings] = useState<MashupManualSettings>(() => ({
    hostTrackId: '',
    guestTrackId: '',
    sampleBeats: 32,
    slots: makeDefaultManualSlots(),
  }));
  const [mashupOutputs, setMashupOutputs] = useState<MashupOutput[]>([]);
  const [activeMashupId, setActiveMashupId] = useState<string | null>(null);
  const [isMashupRendering, setIsMashupRendering] = useState(false);
  const [mashupProgress, setMashupProgress] = useState(0);
  const [mashupMessage, setMashupMessage] = useState('');
  const [mashupIsPlaying, setMashupIsPlaying] = useState(false);
  const [mashupPlayhead, setMashupPlayhead] = useState(0);
  const [mashupDuration, setMashupDuration] = useState(0);

  const [isRendering, setIsRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [duration, setDuration] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const mashupAudioRef = useRef<HTMLAudioElement>(null);
  const vocalOutputUrlRef = useRef<string | null>(null);
  const versionUrlsRef = useRef(new Set<string>());
  const versionCounterRef = useRef(0);
  const generationTokenRef = useRef(0);
  const mashupUrlsRef = useRef(new Set<string>());
  const mashupCounterRef = useRef(0);
  const mashupGenerationTokenRef = useRef(0);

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
  const mashupSelectedIds = useMemo(() => readyTracks
    .filter((track) => !mashupSelection || mashupSelection.includes(track.id))
    .map((track) => track.id), [readyTracks, mashupSelection]);
  const activeMashup = mashupOutputs.find((output) => output.id === activeMashupId) ?? null;
  const mashupUrl = activeMashup?.url ?? null;
  const mashupPlan = activeMashup?.plan ?? null;
  const suggestedMashupPair = useMemo(
    () => chooseMashupStemPair(readyTracks, mashupSettings, 0),
    [readyTracks, mashupSettings],
  );
  const manualHostTrack = readyTracks.find((track) => track.id === manualMashupSettings.hostTrackId)
    ?? suggestedMashupPair?.host
    ?? readyTracks[0]
    ?? null;
  const manualGuestCandidate = readyTracks.find((track) => track.id === manualMashupSettings.guestTrackId)
    ?? suggestedMashupPair?.guest
    ?? readyTracks.find((track) => track.id !== manualHostTrack?.id)
    ?? null;
  const manualGuestTrack = manualGuestCandidate?.id !== manualHostTrack?.id
    ? manualGuestCandidate
    : readyTracks.find((track) => track.id !== manualHostTrack?.id) ?? null;
  const manualStemsReady = Boolean(manualHostTrack?.stems && manualGuestTrack?.stems
    && manualHostTrack.id !== manualGuestTrack.id);
  const manualCompatibility = manualHostTrack && manualGuestTrack && manualHostTrack.id !== manualGuestTrack.id
    ? inspectMashupPair(manualHostTrack, manualGuestTrack)
    : null;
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

  useEffect(() => {
    const urls = mashupUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  const clearGeneratedVersions = useCallback(() => {
    generationTokenRef.current++;
    mashupGenerationTokenRef.current++;
    versionCounterRef.current = 0;
    mashupCounterRef.current = 0;
    audioRef.current?.pause();
    mashupAudioRef.current?.pause();
    for (const version of versions) {
      URL.revokeObjectURL(version.url);
      versionUrlsRef.current.delete(version.url);
    }
    for (const output of mashupOutputs) {
      URL.revokeObjectURL(output.url);
      mashupUrlsRef.current.delete(output.url);
    }
    setVersions([]);
    setActiveVersionId(null);
    setIsPlaying(false);
    setPlayhead(0);
    setDuration(0);
    setMashupOutputs([]);
    setActiveMashupId(null);
    setMashupIsPlaying(false);
    setMashupPlayhead(0);
    setMashupDuration(0);
  }, [versions, mashupOutputs]);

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
    mashupAudioRef.current?.pause();
    setMashupIsPlaying(false);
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
      mashupAudioRef.current?.pause();
      setMashupIsPlaying(false);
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
    setMashupSelection((prev) => {
      const current = prev ?? readyTracks.map((track) => track.id);
      return current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
    });
  };

  const selectAllMashupTracks = () => setMashupSelection(null);
  const clearMashupSelection = () => setMashupSelection([]);

  const updateManualSlot = (
    index: number,
    patch: Partial<MashupManualSettings['slots'][number]>,
  ) => {
    setManualMashupSettings((previous) => ({
      ...previous,
      slots: previous.slots.map((slot, slotIndex) => (
        slotIndex === index ? { ...slot, ...patch } : slot
      )),
    }));
  };

  const addManualSlot = () => {
    setManualMashupSettings((previous) => ({
      ...previous,
      slots: previous.slots.length >= 12
        ? previous.slots
        : [...previous.slots, {
          hostSection: 'chorus',
          guestSection: 'chorus',
          other: true,
          drums: true,
          bass: true,
          vocals: true,
        }],
    }));
  };

  const removeManualSlot = () => {
    setManualMashupSettings((previous) => ({
      ...previous,
      slots: previous.slots.length > 1 ? previous.slots.slice(0, -1) : previous.slots,
    }));
  };

  const resetManualSlots = () => {
    setManualMashupSettings((previous) => ({
      ...previous,
      slots: makeDefaultManualSlots(),
    }));
  };

  const changeManualHost = (hostTrackId: string) => {
    setManualMashupSettings((previous) => ({
      ...previous,
      hostTrackId,
      guestTrackId: previous.guestTrackId === hostTrackId
        ? (readyTracks.find((track) => track.id !== hostTrackId)?.id ?? '')
        : previous.guestTrackId,
    }));
  };

  const changeManualGuest = (guestTrackId: string) => {
    setManualMashupSettings((previous) => ({ ...previous, guestTrackId }));
  };

  const prepareMashupSources = async (
    sourceTracks: Track[],
    pair: { host: Track; guest: Track } | null,
  ): Promise<Track[]> => {
    let prepared = [...sourceTracks];
    if (!pair) return prepared;
    if (isConstrainedDevice) {
      setMashupMessage('Mobile-safe mode · using lightweight full-mix planner');
      return prepared.map((track) => ({ ...track, stems: undefined }));
    }

    const preparedById = new Map(prepared.map((track) => [track.id, track]));
    try {
      setMashupMessage('Analyzing verse, chorus and bridge sections locally…');
      const structured = await analyzeTrackStructures([pair.host, pair.guest], (progress, message) => {
        setMashupProgress(Math.min(0.2, 0.02 + progress * 0.5));
        setMashupMessage(message);
      });
      for (const track of structured) preparedById.set(track.id, track);
    } catch (error) {
      console.warn('Local section analysis unavailable; continuing with beat-grid analysis.', error);
      setMashupMessage('Section AI unavailable · using beat-grid fallback');
    }

    for (const id of [pair.host.id, pair.guest.id]) {
      const track = preparedById.get(id);
      if (!track?.buffer || track.stems) continue;
      try {
        setMashupMessage(`Separating stems locally · ${track.name}`);
        const stems = await makeTrackStems(track.buffer, (progress, message) => {
          setMashupProgress(0.2 + progress * 0.42 / 2);
          setMashupMessage(message);
        });
        preparedById.set(id, { ...track, stems });
      } catch (error) {
        console.warn(`Could not separate ${track.name}; using full-mix fallback.`, error);
        setMashupMessage('Stem separation unavailable · using full-mix fallback');
      }
    }
    const activeStemIds = new Set([pair.host.id, pair.guest.id]);
    prepared = prepared.map((track) => {
      const next = preparedById.get(track.id) ?? track;
      return activeStemIds.has(track.id) ? next : { ...next, stems: undefined };
    });
    setTracks((previous) => previous.map((track) => preparedById.get(track.id) ?? track));
    return prepared;
  };

  const handleGenerateMashup = async () => {
    if (mashupSelectedIds.length < 2) {
      showToast('Select at least 2 ready tracks to build a mashup.');
      return;
    }
    const chosen = readyTracks.filter((track) => mashupSelectedIds.includes(track.id));
    setIsMashupRendering(true);
    setMashupProgress(0);
    setMashupMessage('Choosing a host and guest role…');
    audioRef.current?.pause();
    setIsPlaying(false);
    mashupAudioRef.current?.pause();
    setMashupIsPlaying(false);
    const token = ++mashupGenerationTokenRef.current;
    try {
      const variation = mashupCounterRef.current;
      const pair = chooseMashupStemPair(chosen, mashupSettings, variation);
      const prepared = await prepareMashupSources(chosen, pair);

      setMashupProgress(0.62);
      setMashupMessage('Arranging section-aware phrases…');
      const nextPlan = buildMashupPlan(prepared, mashupSelectedIds, mashupSettings, variation);
      await new Promise((r) => setTimeout(r, 40));
      const buffer = await renderMashupMp3(prepared, nextPlan, (p) => {
        setMashupProgress(0.62 + p * 0.38);
        setMashupMessage('Rendering the final local mashup…');
      });
      if (token !== mashupGenerationTokenRef.current) return;
      const url = URL.createObjectURL(buffer);
      mashupUrlsRef.current.add(url);
      const nextNumber = variation + 1;
      const output: MashupOutput = {
        id: `mashup-${nextNumber}`,
        number: nextNumber,
        plan: nextPlan,
        url,
        duration: nextPlan.totalDuration,
      };
      mashupCounterRef.current = nextNumber;
      const nextOutputs = [...mashupOutputs, output];
      if (nextOutputs.length > MAX_SAVED_VERSIONS) {
        const [oldest] = nextOutputs;
        URL.revokeObjectURL(oldest.url);
        mashupUrlsRef.current.delete(oldest.url);
        nextOutputs.shift();
      }
      setMashupOutputs(nextOutputs);
      setActiveMashupId(output.id);
      setMashupDuration(nextPlan.totalDuration);
      setMashupPlayhead(0);
      showToast(`${nextPlan.mode === 'stem-aware' ? 'Stem-aware' : 'Full-mix'} mashup version ${nextNumber} is ready.`);
    } catch (err) {
      console.error(err);
      showToast('Something went wrong while rendering the mashup.');
    } finally {
      setIsMashupRendering(false);
      setMashupProgress(1);
      setMashupMessage('');
    }
  };

  const handleGenerateManualMashup = async () => {
    if (isConstrainedDevice) {
      showToast('Manual stem editing needs a desktop/laptop because stem extraction is memory-intensive.');
      return;
    }
    const host = manualHostTrack;
    const guest = manualGuestTrack;
    if (!host || !guest || host.id === guest.id) {
      showToast('Choose different host and guest tracks.');
      return;
    }
    const selectedIds = [...new Set([...mashupSelectedIds, host.id, guest.id])];
    const chosen = readyTracks.filter((track) => selectedIds.includes(track.id));
    setIsMashupRendering(true);
    setMashupProgress(0);
    setMashupMessage('Preparing the manual stem editor…');
    audioRef.current?.pause();
    setIsPlaying(false);
    mashupAudioRef.current?.pause();
    setMashupIsPlaying(false);
    const token = ++mashupGenerationTokenRef.current;
    try {
      const prepared = await prepareMashupSources(chosen, { host, guest });
      const preparedHost = prepared.find((track) => track.id === host.id);
      const preparedGuest = prepared.find((track) => track.id === guest.id);
      if (!preparedHost?.stems || !preparedGuest?.stems) {
        showToast('Stem preparation failed. Try shorter tracks or use the suggested mode.');
        return;
      }
      setMashupProgress(0.62);
      setMashupMessage('Rendering your manual stem arrangement…');
      const manualPlan = buildManualMashupPlan(prepared, selectedIds, {
        ...manualMashupSettings,
        hostTrackId: host.id,
        guestTrackId: guest.id,
      });
      const buffer = await renderMashupMp3(prepared, manualPlan, (progress) => {
        setMashupProgress(0.62 + progress * 0.38);
        setMashupMessage('Rendering your manual stem arrangement…');
      });
      if (token !== mashupGenerationTokenRef.current) return;
      const url = URL.createObjectURL(buffer);
      mashupUrlsRef.current.add(url);
      const nextNumber = mashupCounterRef.current + 1;
      const output: MashupOutput = {
        id: `mashup-${nextNumber}`,
        number: nextNumber,
        plan: manualPlan,
        url,
        duration: manualPlan.totalDuration,
      };
      mashupCounterRef.current = nextNumber;
      const nextOutputs = [...mashupOutputs, output];
      if (nextOutputs.length > MAX_SAVED_VERSIONS) {
        const [oldest] = nextOutputs;
        URL.revokeObjectURL(oldest.url);
        mashupUrlsRef.current.delete(oldest.url);
        nextOutputs.shift();
      }
      setMashupOutputs(nextOutputs);
      setActiveMashupId(output.id);
      setMashupDuration(manualPlan.totalDuration);
      setMashupPlayhead(0);
      showToast(`Manual mashup version ${nextNumber} is ready.`);
    } catch (error) {
      console.error(error);
      showToast('Something went wrong while rendering the manual mashup.');
    } finally {
      setIsMashupRendering(false);
      setMashupProgress(1);
      setMashupMessage('');
    }
  };

  const handlePrepareManualSources = async () => {
    if (isConstrainedDevice) {
      showToast('Manual stem editing needs a desktop/laptop because stem extraction is memory-intensive.');
      return;
    }
    const host = manualHostTrack;
    const guest = manualGuestTrack;
    if (!host || !guest || host.id === guest.id) {
      showToast('Choose different host and guest tracks.');
      return;
    }
    const selectedIds = [...new Set([...mashupSelectedIds, host.id, guest.id])];
    const chosen = readyTracks.filter((track) => selectedIds.includes(track.id));
    setIsMashupRendering(true);
    setMashupProgress(0);
    setMashupMessage('Preparing stems and section labels locally…');
    audioRef.current?.pause();
    setIsPlaying(false);
    mashupAudioRef.current?.pause();
    setMashupIsPlaying(false);
    const token = ++mashupGenerationTokenRef.current;
    try {
      const prepared = await prepareMashupSources(chosen, { host, guest });
      if (token !== mashupGenerationTokenRef.current) return;
      const preparedHost = prepared.find((track) => track.id === host.id);
      const preparedGuest = prepared.find((track) => track.id === guest.id);
      showToast(preparedHost?.stems && preparedGuest?.stems
        ? 'Stems and LinkSeg section labels are ready.'
        : 'Section labels are ready, but stem separation needs another attempt.');
    } catch (error) {
      console.error(error);
      showToast('Could not prepare the local stems and section labels.');
    } finally {
      setIsMashupRendering(false);
      setMashupProgress(1);
      setMashupMessage('');
    }
  };

  const selectMashupOutput = (output: MashupOutput) => {
    mashupAudioRef.current?.pause();
    setActiveMashupId(output.id);
    setMashupDuration(output.duration);
    setMashupPlayhead(0);
    setMashupIsPlaying(false);
  };

  const toggleMashupPlay = async () => {
    const audio = mashupAudioRef.current;
    if (!audio) return;
    if (audio.paused) {
      audioRef.current?.pause();
      setIsPlaying(false);
      try {
        await audio.play();
        setMashupIsPlaying(true);
      } catch {
        /* ignore */
      }
    } else {
      audio.pause();
      setMashupIsPlaying(false);
    }
  };

  const onMashupTimeUpdate = () => {
    const audio = mashupAudioRef.current;
    if (!audio) return;
    setMashupPlayhead(audio.currentTime);
    setMashupDuration(audio.duration || mashupDuration);
  };

  const onMashupSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const audio = mashupAudioRef.current;
    if (!audio) return;
    const t = Number(e.target.value);
    audio.currentTime = t;
    setMashupPlayhead(t);
  };

  const downloadMashup = () => {
    if (!mashupUrl || !activeMashup) return;
    const a = document.createElement('a');
    a.href = mashupUrl;
    a.download = `mixbuddy-mashup-v${activeMashup.number}-${new Date().toISOString().slice(0, 10)}.mp3`;
    document.body.appendChild(a);
    a.click();
    a.remove();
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
            MixBuddy detects beats and energy, sequences tracks by tempo continuity and the style's energy arc, then beatmatches them with phase-locked phrase transitions, smooth EQ bass swaps and clean mastering &mdash; or builds a mood- and climax-matched mashup from your selected tracks. All local, all in your browser.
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
                <span>{vocalOutput.sourceName} · {formatTime(vocalOutput.duration)} · WAV</span>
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
              <p className="panel-step">05 / Mashup studio</p>
              <h2 className="panel-title">Build a mashup</h2>
              <p className="panel-sub">Pick the tracks and phrase length. Desktop browsers can use local stem separation and section AI to build a host-instrumental / guest-vocal mashup; phones keep a lightweight fallback.</p>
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
                  <span className="field-label">Tracks in this mashup</span>
                  <span className="field-value">{mashupSelectedIds.length}/{readyTracks.length}</span>
                </div>
                <div className="mashup-track-grid">
                  {readyTracks.map((track) => {
                    const active = mashupSelectedIds.includes(track.id);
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
                          <small>{a ? `${Math.round(a.bpm)} BPM · ${a.mood} · ${a.key.camelot}` : 'Analyzing…'}</small>
                        </span>
                        <span className="mashup-chip-check" aria-hidden="true">{active ? '✓' : ''}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="mashup-editor-tabs" role="tablist" aria-label="Mashup workflow">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mashupEditorMode === 'suggested'}
                  className={`mashup-editor-tab ${mashupEditorMode === 'suggested' ? 'active' : ''}`}
                  onClick={() => setMashupEditorMode('suggested')}
                >
                  AI suggestion
                  <small>Ranked starting point</small>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mashupEditorMode === 'manual'}
                  className={`mashup-editor-tab ${mashupEditorMode === 'manual' ? 'active' : ''}`}
                  onClick={() => setMashupEditorMode('manual')}
                >
                  Manual stem editor
                  <small>Arrange phrase slots yourself</small>
                </button>
              </div>

              {mashupEditorMode === 'suggested' ? (
                <>
                  <div className="mashup-controls">
                    <label className="field">
                      <span className="field-label">Sample phrase length</span>
                      <div className="mini-pills">
                        {MASHUP_SAMPLE_BEATS.map((beats) => (
                          <button
                            key={beats}
                            type="button"
                            className={`mini-pill ${mashupSettings.sampleBeats === beats ? 'active' : ''}`}
                            onClick={() => setMashupSettings((p) => ({ ...p, sampleBeats: beats }))}
                          >
                            {beats} beats
                          </button>
                        ))}
                      </div>
                      <p className="duration-help">Climax phrases are cut on the bar grid and locked to one shared tempo — original keys, no time-stretch.</p>
                    </label>
                    <label className="field">
                      <span className="field-label">Mashup approach</span>
                      <div className="style-pills mashup-style-pills">
                        {MASHUP_STYLES.map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            className={`style-pill ${mashupSettings.style === s.id ? 'active' : ''}`}
                            onClick={() => setMashupSettings((p) => ({ ...p, style: s.id }))}
                          >
                            <span className="style-pill-name">{s.name}</span>
                            <span className="style-pill-desc">{s.desc}</span>
                          </button>
                        ))}
                      </div>
                    </label>
                  </div>

                  <div className="generate-box">
                    <button
                      type="button"
                      className={`btn-generate ${isMashupRendering ? 'is-working' : ''}`}
                      onClick={() => void handleGenerateMashup()}
                      disabled={isMashupRendering || analyzing || mashupSelectedIds.length < 2}
                    >
                      <span className="btn-generate-glow" />
                      <span className="btn-generate-inner">
                        {isMashupRendering ? (
                          <>
                            <span className="spinner" />
                            {mashupMessage || 'Building mashup…'} {Math.round(mashupProgress * 100)}%
                          </>
                        ) : analyzing ? (
                          <>
                            <span className="spinner" />
                            Analyzing tracks…
                          </>
                        ) : (
                          <>
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 15V9m4 9V6m4 12V3m4 15V9m4 6V6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                            {mashupOutputs.length ? 'Generate another mashup' : 'Generate Mashup'}
                          </>
                        )}
                      </span>
                    </button>
                    <p className="generate-note">
                      {mashupSelectedIds.length < 2
                        ? 'Select at least 2 ready tracks to build a mashup.'
                        : isConstrainedDevice
                          ? `${mashupSelectedIds.length} tracks selected · mobile-safe full-mix fallback (no heavy stem model).`
                          : `${mashupSelectedIds.length} tracks selected · local AI chooses a host + guest, labels sections, separates stems and ranks musical phrases.`}
                    </p>
                  </div>
                </>
              ) : (
                <div className="manual-editor">
                  <p className="manual-editor-intro">
                    Choose a host instrumental and guest vocal, then decide which stems play in each bar-locked phrase slot. Audio stays local; rendering prepares HTDemucs stems and LinkSeg section labels on this device.
                  </p>

                  <div className="manual-pair-grid">
                    <label className="field">
                      <span className="field-label">Host instrumental</span>
                      <select
                        className="vocal-select"
                        value={manualHostTrack?.id ?? ''}
                        onChange={(event) => changeManualHost(event.target.value)}
                        disabled={isMashupRendering || analyzing}
                      >
                        {readyTracks.map((track) => (
                          <option key={track.id} value={track.id}>{track.name}</option>
                        ))}
                      </select>
                      <small className="manual-select-meta">
                        {manualHostTrack?.analysis ? `${Math.round(manualHostTrack.analysis.bpm)} BPM · ${manualHostTrack.analysis.key.camelot} · ${manualHostTrack.analysis.mood}` : 'Choose a ready track'}
                      </small>
                    </label>
                    <label className="field">
                      <span className="field-label">Guest vocal</span>
                      <select
                        className="vocal-select"
                        value={manualGuestTrack?.id ?? ''}
                        onChange={(event) => changeManualGuest(event.target.value)}
                        disabled={isMashupRendering || analyzing}
                      >
                        {readyTracks.filter((track) => track.id !== manualHostTrack?.id).map((track) => (
                          <option key={track.id} value={track.id}>{track.name}</option>
                        ))}
                      </select>
                      <small className="manual-select-meta">
                        {manualGuestTrack?.analysis ? `${Math.round(manualGuestTrack.analysis.bpm)} BPM · ${manualGuestTrack.analysis.key.camelot} · ${manualGuestTrack.analysis.mood}` : 'Choose a ready track'}
                      </small>
                    </label>
                  </div>

                  {manualCompatibility && (
                    <div className={`manual-compatibility ${manualCompatibility.harmonic ? 'compatible' : 'warning'}`} role="status">
                      <strong>{manualCompatibility.harmonic ? 'Harmonic warning check passed' : 'Harmonic caution'}</strong>
                      <span>
                        {manualHostTrack?.analysis?.key.camelot} → {manualCompatibility.hostEffectiveCamelot}
                        {' + '}
                        {manualGuestTrack?.analysis?.key.camelot} → {manualCompatibility.guestEffectiveCamelot}
                        {' · target '}
                        {Math.round(manualCompatibility.targetBpm)} BPM
                      </span>
                      <small>
                        {manualCompatibility.harmonic
                          ? `Keys remain Camelot-compatible after pitch-fader sync; tempo distance is ${manualCompatibility.tempoDeltaPercent.toFixed(1)}%.`
                          : `The selected phrases may clash harmonically after pitch-fader sync; try another guest or use shorter slots. Tempo distance is ${manualCompatibility.tempoDeltaPercent.toFixed(1)}%.`}
                      </small>
                    </div>
                  )}

                  <div className="manual-editor-toolbar">
                    <div className="field">
                      <span className="field-label">Phrase size</span>
                      <div className="mini-pills">
                        {MASHUP_SAMPLE_BEATS.map((beats) => (
                          <button
                            key={beats}
                            type="button"
                            className={`mini-pill ${manualMashupSettings.sampleBeats === beats ? 'active' : ''}`}
                            onClick={() => setManualMashupSettings((previous) => ({ ...previous, sampleBeats: beats }))}
                          >
                            {beats} beats
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="manual-slot-actions">
                      <button type="button" className="btn-ghost" onClick={addManualSlot} disabled={manualMashupSettings.slots.length >= 12}>+ Add slot</button>
                      <button type="button" className="btn-ghost" onClick={removeManualSlot} disabled={manualMashupSettings.slots.length <= 1}>Remove last</button>
                      <button type="button" className="btn-ghost" onClick={resetManualSlots}>Reset</button>
                    </div>
                  </div>

                  <div className="manual-slot-list">
                    {manualMashupSettings.slots.map((slot, index) => (
                      <div className="manual-slot" key={`manual-slot-${index}`}>
                        <div className="manual-slot-head">
                          <strong>Slot {index + 1}</strong>
                          <span>{slot.hostSection} + {slot.guestSection}</span>
                        </div>
                        <div className="manual-slot-selects">
                          <label className="field">
                            <span className="field-label">Host phrase</span>
                            <select
                              className="vocal-select"
                              value={slot.hostSection}
                              onChange={(event) => updateManualSlot(index, { hostSection: event.target.value })}
                            >
                              {mashupSectionOptions(manualHostTrack, slot.hostSection).map((section) => (
                                <option key={section} value={section}>{section}</option>
                              ))}
                            </select>
                          </label>
                          <label className="field">
                            <span className="field-label">Guest vocal phrase</span>
                            <select
                              className="vocal-select"
                              value={slot.guestSection}
                              onChange={(event) => updateManualSlot(index, { guestSection: event.target.value })}
                            >
                              {mashupSectionOptions(manualGuestTrack, slot.guestSection).map((section) => (
                                <option key={section} value={section}>{section}</option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="manual-stem-toggles" aria-label={`Stems in slot ${index + 1}`}>
                          {MANUAL_STEM_TOGGLES.map((toggle) => (
                            <button
                              key={toggle.key}
                              type="button"
                              className={`manual-stem-toggle ${slot[toggle.key] ? 'active' : ''}`}
                              aria-pressed={slot[toggle.key]}
                              onClick={() => updateManualSlot(index, { [toggle.key]: !slot[toggle.key] })}
                            >
                              <span aria-hidden="true">{slot[toggle.key] ? '✓' : '＋'}</span>
                              {toggle.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="manual-prep-row">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void handlePrepareManualSources()}
                      disabled={isMashupRendering || analyzing || isConstrainedDevice || !manualHostTrack || !manualGuestTrack || manualHostTrack.id === manualGuestTrack.id}
                    >
                      {isMashupRendering ? 'Preparing locally…' : 'Prepare stems & labels'}
                    </button>
                    <span>
                      {manualStemsReady
                        ? 'HTDemucs stems ready · LinkSeg labels will appear in the slot menus.'
                        : 'Optional: prepare local HTDemucs stems and LinkSeg labels before rendering.'}
                    </span>
                  </div>

                  <div className="generate-box">
                    <button
                      type="button"
                      className={`btn-generate ${isMashupRendering ? 'is-working' : ''}`}
                      onClick={() => void handleGenerateManualMashup()}
                      disabled={isMashupRendering || analyzing || isConstrainedDevice || !manualHostTrack || !manualGuestTrack || manualHostTrack.id === manualGuestTrack.id}
                    >
                      <span className="btn-generate-glow" />
                      <span className="btn-generate-inner">
                        {isMashupRendering ? (
                          <>
                            <span className="spinner" />
                            {mashupMessage || 'Rendering manual preview…'} {Math.round(mashupProgress * 100)}%
                          </>
                        ) : (
                          <>
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 15V9m4 9V6m4 12V3m4 15V9m4 6V6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                            Render manual preview
                          </>
                        )}
                      </span>
                    </button>
                    <p className="generate-note">
                      {isConstrainedDevice
                        ? 'Manual stem editing is disabled on this memory-constrained device; use the AI suggestion fallback.'
                        : !manualHostTrack || !manualGuestTrack
                          ? 'Choose two ready tracks to start the manual editor.'
                          : manualStemsReady
                            ? 'Stems are ready · render again after changing a slot to preview the synchronized arrangement.'
                            : 'Rendering prepares the two selected stem sets locally, then previews this phrase arrangement.'}
                    </p>
                  </div>
                </div>
              )}
            </>
          )}

          {mashupPlan && mashupUrl && (
            <div className="result-body mashup-result">
              <div className="mashup-result-head">
                <div>
                  <h3 className="panel-title">Mashup · Version {activeMashup?.number}</h3>
                  <p className="panel-sub">{mashupPlan.mode === 'manual' ? 'Manual stem arrangement' : mashupPlan.mode === 'stem-aware' ? 'Stem-aware AI arrangement' : 'Full-mix fallback'} · {mashupPlan.blockCount} × {mashupPlan.sampleBeats}-beat phrase blocks · {mashupPlan.targetBpm} BPM · {formatTime(mashupPlan.totalDuration)} · max {mashupPlan.maxSimultaneous} simultaneous layers</p>
                </div>
                <button className="btn-secondary" type="button" onClick={downloadMashup}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 19h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                  Download MP3
                </button>
              </div>
              {mashupOutputs.length > 0 && (
                <div className="version-picker" aria-label="Saved mashup versions">
                  <span className="version-picker-label">Versions</span>
                  {mashupOutputs.map((output) => (
                    <button
                      key={output.id}
                      type="button"
                      className={`version-pill ${activeMashupId === output.id ? 'active' : ''}`}
                      onClick={() => selectMashupOutput(output)}
                      aria-pressed={activeMashupId === output.id}
                    >
                      Version {output.number} <span>{formatTime(output.duration)}</span>
                    </button>
                  ))}
                </div>
              )}
              {mashupPlan.excludedTrackIds.length > 0 && (
                <p className="sync-note" role="status">
                  {mashupPlan.excludedTrackIds.length} selected track(s) left out to stay within the 12-track browser budget.
                </p>
              )}
              <SetMap
                plan={mashupPlan}
                playhead={mashupPlayhead}
                eyebrow="Mashup map · EQ-carved phrase blocks"
                title="Your mashup, mapped out"
                deckLabel="layers"
              />
              <div className="mashup-notes">
                {mashupPlan.harmonyNotes.map((note, i) => <p key={i}>{note}</p>)}
              </div>
              <div className="timeline">
                <div className="timeline-caption">
                  <span>Layer lanes · one bass owner per block</span>
                  <span className="timeline-eq-key"><b>Equal-power</b> downbeat crossfades · <b>EQ carving</b> · <b>bar-locked</b></span>
                </div>
                <LayerTimeline
                  tracks={readyTracks}
                  layers={mashupPlan.layers}
                  totalDuration={mashupPlan.totalDuration}
                  playhead={mashupPlayhead}
                />
              </div>
              <div className="player">
                <button type="button" className="play-btn" onClick={() => void toggleMashupPlay()} aria-label={mashupIsPlaying ? 'Pause' : 'Play'}>
                  {mashupIsPlaying ? (
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="3.2" height="14" rx="1"/><rect x="14.8" y="5" width="3.2" height="14" rx="1"/></svg>
                  ) : (
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13l11-6.5L7 5.5Z"/></svg>
                  )}
                </button>
                <div className="player-body">
                  <div className="player-top">
                    <span className="player-title">MixBuddy · Mashup Version {activeMashup?.number}</span>
                    <span className="player-time">{formatTime(mashupPlayhead)} <span className="player-time-dim">/ {formatTime(mashupDuration || mashupPlan.totalDuration)}</span></span>
                  </div>
                  <input
                    type="range"
                    className="range range-seek"
                    min={0}
                    max={mashupDuration || mashupPlan.totalDuration || 0}
                    step={0.1}
                    value={Math.min(mashupPlayhead, mashupDuration || mashupPlan.totalDuration || 0)}
                    onChange={onMashupSeek}
                  />
                </div>
                <audio
                  key={activeMashup?.id}
                  ref={mashupAudioRef}
                  src={mashupUrl}
                  onTimeUpdate={onMashupTimeUpdate}
                  onLoadedMetadata={onMashupTimeUpdate}
                  onEnded={() => setMashupIsPlaying(false)}
                  onPause={() => setMashupIsPlaying(false)}
                  onPlay={() => setMashupIsPlaying(true)}
                />
              </div>
              <p className="vocal-caveat">
                {mashupPlan.mode === 'manual'
                  ? 'Manual local stem arrangement: each slot uses the selected LinkSeg-labeled host and guest phrases, with independent drums, bass, other and vocal toggles. Re-render after edits to preview; HTDemucs never uploads audio.'
                  : mashupPlan.mode === 'stem-aware'
                    ? 'Stem-aware local AI arrangement: one host instrumental, one guest vocal and separate drums/bass/other stems. LinkSeg labels sections; HTDemucs never uploads audio.'
                  : 'Mashups are built entirely in your browser from your imported audio. Original keys are preserved via subtle pitch-fader sync (±8%) with no time-stretch; mobile uses the lightweight full-mix fallback.'}
              </p>
            </div>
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
