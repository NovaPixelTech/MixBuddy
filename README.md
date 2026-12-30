# MixBuddy — Your AI DJ

MixBuddy is a modern, browser-based **AI DJ mix creator**. Import your local audio library and it automatically builds a beat-matched set with professional DJ phrasing — not just a concatenated playlist.

Everything runs **locally in your browser**: no uploads, no servers, no accounts.

## What it does

- **Import anything** — drag & drop MP3, WAV, M4A, AAC, FLAC, OGG, AIFF, WMA (any format your browser can decode), from multiple files at once.
- **Beatmap & music analysis** — for every track it extracts BPM and beat timestamps, refines beat phase against spectral-flux onsets, and estimates beat-grid confidence plus energy / low / high envelopes, intro / drop / outro points, brightness and mood.
- **Pro DJ sequencing** — tracks are ordered by tempo continuity and the style's energy arc. Tracks play at their original key; key compatibility is used for suggestions, never transposition.
- **One shared beat grid** — a common target BPM is chosen; entry points snap to bar-aligned beats so every transition lines up on the grid.
- **2-deck phrasing, never stacked decks** — phrase-aligned equal-power crossfades and smooth EQ bass swaps, selectable at 4 / 8 / 16 / 32 / 64 / 128 beats. At most two decks are audible at once; very long transition choices may reduce the number of unique tracks to preserve clean handovers.
- **4 deterministic styles** — `Club` (energy arc + bass swaps), `Progressive` (slow build & breakdown), `Peak Time` (high drive, fast blends) and `Smooth` (gentle extended blends).
- **Alternate versions** — generate multiple arrangements with the same settings, switch between saved versions, and download the selected version. Versions vary track order and phrase-aligned entry points.
- **Beat-locked phrase looping** — if the requested duration exceeds the available source material, MixBuddy reuses aligned musical phrases with AudioBufferSource loop points to meet the target without time-stretching.
- **Harmonic suggestions** — recommends the largest compatible key group using same-key, relative major/minor, and adjacent Camelot relationships; optionally mix only that group.
- **Section-block mashup composer** — LinkSeg labels whole intro / verse / chorus / bridge / outro regions locally and hands each intact region to you as a block. Arrange them across up to four parallel decks by magnetically dragging (or Ctrl+drag copying) blocks on the timeline, play two verses at once, and shape each block's live volume curve (auto-balanced to 100% combined by default) and entry join while the mashup plays. Every inserted section is beatmapped to the same target tempo with pitch-preserving WSOLA so all decks run at one exact BPM while original keys stay untouched (toggleable off for original tempos), with an optional live-only tick-tock metronome (never exported). Camelot key hints flag abrupt joins or clashes, and you can export the exact arrangement as MP3.
- **Local AI vocal removal** — HTDemucs v4 separates a selected imported track or finished mix in a background worker and exports either an instrumental or an acapella (vocals only) as WAV. The model is loaded on demand and cached on-device; audio is never uploaded.
- **Real DJ techniques** — equal-power crossfades, smooth EQ bass swap (low-end handover on the beat grid), filter opening on intros, filter close on outros, all scheduled on an `OfflineAudioContext`.
- **Consistent mastering** — loudness is matched using the actual selected section or loop phrase, every deck feeds the same neutral master high-pass and compression, and the final mix is peak-normalised to -1 dBFS. Per-deck EQ automation is limited to transition / intro / outro cues; normal deck playback uses the same passband.
- **Visual set map & lane timeline** — energy curve with mix-event markers, deck count badges, and a per-track lane view.
- **Live playback & MP3 export** — preview and download your finished 256 kbps MP3 mix.

## How the section-block composer works

Instead of splitting songs into stems or slicing phrases, the mashup studio keeps whole musical regions intact:

1. **Local section analysis** — LinkSeg labels intro / verse / chorus / bridge / instrumental / outro regions for your selected tracks, entirely on your device.
2. **Whole-region blocks** — every detected region becomes a playable block with its original start/end times, BPM, Camelot key and label. No stem separation, slicing or pitch shifting is used; each block plays its intact region beatmapped to the shared tempo.
3. **Magnetic multi-deck arrangement** — work with up to four parallel decks (e.g. two verses playing at once). Choose the destination deck in **Add blocks to** above the block library or on each block card, and move any placed block between decks from its **Deck** dropdown. Dragging blocks on the timeline **magnets** them to the nearest block boundary on the target deck (same deck or another deck lane), so a block always plays right when the previous block on that deck ends — **no gaps and no overlaps**, all without stopping playback. Dragging a deck's block horizontally also **moves that deck's whole sequence** (snapping to the other decks' block boundaries when nearby) so Deck B is never stuck at 0:00 when Deck A has blocks. Hold **Ctrl (or Cmd) + drag** to **copy** a block instead of moving it. A one-click **Chain** button starts a deck where the others end.
4. **Auto-100% & live volume curves** — every new block starts with an **Auto mix** curve that automatically levels blocks playing simultaneously so their combined volume reaches **100%** (50% + 50% for two blocks, ~33% each for three, 100% when alone). You can override any block at any moment by drawing its curve live or picking **Flat / Fade in / Fade out / Swell** presets (applied to active gain automation without stopping playback), and click **Auto mix** to return to automatic balancing. Each block also has a **join** entry fade (hard cut, 0.25 s short, 0.6 s smooth) that shapes its attack without overlapping its neighbor.
5. **Beatmap to one tempo & metronome** — enabled by default, all inserted sections are pitch-preserving time-stretched (WSOLA) to a single target BPM (auto median of your arrangement, or a custom BPM from 60–180), so parallel decks and sequential joins share exactly the same tempo without changing key. Turn it off to play original tempos. A **Metronome (tick-tock)** checkbox plays an accent-on-downbeat click track in the arrangement tempo during **live playback only** — it is synthesized on a separate real-time bus and is **never included in exported MP3s**.
6. **Real-time playback** — a Web Audio sequencer schedules the prepared whole-section buffers across all decks, with instant start, pause, seek, a shared playhead and live deck highlight. Curve edits re-schedule gain automation in place; timeline drags re-schedule clips from the current playhead without interrupting the mix.
7. **Harmonic heads-up** — incompatible Camelot keys are flagged both for adjacent joins within a deck and for blocks overlapping across decks.
8. **Optional MP3 export** — when you want a file, the exact beatmapped multi-deck arrangement is rendered offline through the same block layout, levels and envelopes and encoded at 256 kbps (metronome excluded).

## Tech stack

React 19 + TypeScript + Vite, Web Audio API (`AudioContext`, `OfflineAudioContext`, `BiquadFilterNode`, `DynamicsCompressorNode`), `music-tempo` for tempo and beat tracking, ONNX Runtime Web + LinkSeg for local section labeling, HTDemucs for the separate vocal-removal tool, and `@breezystack/lamejs` for MP3 encoding. Pitch-preserving WSOLA time-stretch beatmaps mashup sections to a shared tempo; beat matching in the DJ mix uses phase-refined grids and subtle playbackRate corrections.

### Vocal-removal model and attribution

The app loads the HTDemucs embedded ONNX model on demand from a pinned Hugging Face revision; the model file is not bundled with MixBuddy. After the first download it is stored on-device in Origin Private File System (OPFS) chunks — with Cache Storage as a fallback and automatic migration — and reused on later runs (subject to browser storage limits/settings). On phones and low-memory devices the inference worker is released after 15 seconds of inactivity so the ONNX Runtime WASM heap is returned to the OS. On WebKit (all iOS browsers and Safari) MixBuddy loads ONNX Runtime's plain WASM-only build with graph optimization disabled, avoiding the known WebKit JSEP/asyncify WASM JIT memory regression; WebGPU remains available on non-WebKit browsers.

**iPhone/iPad limitation:** HTDemucs needs roughly 1.5–2.5 GB of peak memory, while iOS caps a browser tab's footprint around 1.5–2 GB. If that limit is exceeded, iOS silently kills the tab and reloads the page (imported tracks are lost). This is a platform ceiling rather than an app bug; for reliable vocal removal of full tracks or mixes, use a laptop/desktop browser. The app detects a mid-run reload and explains it on the next visit.

The upstream [Demucs project](https://github.com/facebookresearch/demucs) and [demucs-web converter](https://github.com/timcsy/demucs-web) are MIT-licensed. An MIT license notice for the same embedded model is available in this [model mirror](https://huggingface.co/notabilia/uvr5-models/blob/94440723d4f98c98e1b767f7a20786a99e651ca3/htdemucs_embedded.LICENSE). The model was trained using third-party music datasets; the app does not make a legal determination about those datasets' terms.

### Mashup section model

The mashup composer vendors the MIT-licensed browser port of [LinkSeg-web](https://github.com/elicwhite/LinkSeg-web) and downloads its approximately 1.5 MB ONNX weights on demand, cached locally in OPFS. The LinkSeg weights are licensed **CC-BY 4.0** and require attribution: M. Buisson, B. McFee, and S. Essid, *Using Pairwise Link Prediction and Graph Attention Networks for Music Structure Analysis*, ISMIR 2024 ([project](https://github.com/morgan76/LinkSeg), [license](https://creativecommons.org/licenses/by/4.0/)). LinkSeg is a section-labeling model, not a generative remix model; the composer plays the labeled whole regions with pitch-preserving tempo alignment, and all imported audio remains local.

## Run locally

```bash
npm install
npm run dev
```

```bash
npm run build     # production build in dist/
npm run lint
```

## Deploy

GitHub Pages deployment is automated via `.github/workflows/deploy.yml` on every push to `main`. Enable **Settings → Pages → Source: GitHub Actions** in the repository.

---

Made for music lovers. 🎧
