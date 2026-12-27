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
- **AI-assisted mashup studio** — select imported tracks, choose 16 / 32 / 64 / 128-beat phrase blocks and a mashup approach (`Harmonic`, `Energy arc`, `Vocal-forward`, `Peak time`). On desktop, local HTDemucs separates a directional host instrumental and guest vocal, while LinkSeg labels intro / verse / chorus / bridge sections and guides phrase selection. The result uses one host, one guest and separate drums / bass / other stems instead of stacking full mixes. The **Manual stem editor** exposes host/guest section slots, per-slot stem toggles, synchronized preview and local harmonic/tempo warnings, while AI suggestion mode remains available as a starting template. Original keys are preserved (no time-stretch), versions are saved, and the result is previewable and downloadable as MP3. Phones use a lightweight full-mix fallback.
- **Local AI vocal removal** — HTDemucs v4 separates a selected imported track or finished mix in a background worker and exports either an instrumental or an acapella (vocals only) as WAV. The model is loaded on demand and cached on-device; audio is never uploaded.
- **Real DJ techniques** — equal-power crossfades, smooth EQ bass swap (low-end handover on the beat grid), filter opening on intros, filter close on outros, all scheduled on an `OfflineAudioContext`.
- **Consistent mastering** — loudness is matched using the actual selected section or loop phrase, every deck feeds the same neutral master high-pass and compression, and the final mix is peak-normalised to -1 dBFS. Per-deck EQ automation is limited to transition / intro / outro cues; normal deck playback uses the same passband.
- **Visual set map & lane timeline** — energy curve with mix-event markers, deck count badges, and a per-track lane view.
- **Live playback & MP3 export** — preview and download your finished 256 kbps MP3 mix.

## Mashup techniques used

The mashup engine applies standard DJ/producer mashup practices on the existing beat grid:

1. **Stem-aware host/guest roles** — the host is selected for a stable low-end foundation and the guest for a strong vocal/melodic role; the directional pairing is harmonic- and tempo-aware rather than treating two songs as interchangeable.
2. **AI section labels + phrase scoring** — LinkSeg's local section model identifies verse / chorus / bridge / intro / outro regions, then candidate bar-aligned phrases are scored using labels, energy/low/high envelopes, coarse phrase chroma, drop position and tension-to-release onset.
3. **Pitch-fader tempo lock** — a shared target BPM is chosen from the selected tracks; decks use subtle `playbackRate` adjustments (≤ ±8%) with no key transposition and no time-stretch.
4. **Stem-aware frequency separation / one bass owner** — each block uses one host bass, host drums/other and one guest vocal, with conservative EQ bands and no competing full-song vocals or basslines.
5. **Phrase-block arrangement** — intro filter open, build, synchronized-climax blocks, breakdown strip-back, final drop with harmonic bass handover, and outro filter close, all on the bar grid with equal-power downbeat crossfades and section EQ ramps.
6. **Loudness matching & mastering** — each layer is gain-matched to the selected phrase and the summed output goes through master high-pass, gentle glue compression and peak normalisation.
7. **Manual/hybrid workflow** — users can replace automatic phrase selection with explicit host/guest section slots and independent stem toggles. The editor warns about effective Camelot compatibility after pitch-fader sync, then renders a synchronized local preview.

## Tech stack

React 19 + TypeScript + Vite, Web Audio API (`AudioContext`, `OfflineAudioContext`, `BiquadFilterNode`, `DynamicsCompressorNode`), `music-tempo` for tempo and beat tracking, ONNX Runtime Web + HTDemucs and LinkSeg for local AI analysis, and `@breezystack/lamejs` for MP3 mastering. No time-stretch (WSOLA) is used; beat matching uses phase-refined grids and subtle playbackRate corrections.

### Vocal-removal model and attribution

The app loads the HTDemucs embedded ONNX model on demand from a pinned Hugging Face revision; the model file is not bundled with MixBuddy. After the first download it is stored on-device in Origin Private File System (OPFS) chunks — with Cache Storage as a fallback and automatic migration — and reused on later runs (subject to browser storage limits/settings). On phones and low-memory devices the inference worker is released after 15 seconds of inactivity so the ONNX Runtime WASM heap is returned to the OS. On WebKit (all iOS browsers and Safari) MixBuddy loads ONNX Runtime's plain WASM-only build with graph optimization disabled, avoiding the known WebKit JSEP/asyncify WASM JIT memory regression; WebGPU remains available on non-WebKit browsers.

**iPhone/iPad limitation:** HTDemucs needs roughly 1.5–2.5 GB of peak memory, while iOS caps a browser tab's footprint around 1.5–2 GB. If that limit is exceeded, iOS silently kills the tab and reloads the page (imported tracks are lost). This is a platform ceiling rather than an app bug; for reliable vocal removal of full tracks or mixes, use a laptop/desktop browser. The app detects a mid-run reload and explains it on the next visit.

The upstream [Demucs project](https://github.com/facebookresearch/demucs) and [demucs-web converter](https://github.com/timcsy/demucs-web) are MIT-licensed. An MIT license notice for the same embedded model is available in this [model mirror](https://huggingface.co/notabilia/uvr5-models/blob/94440723d4f98c98e1b767f7a20786a99e651ca3/htdemucs_embedded.LICENSE). The model was trained using third-party music datasets; the app does not make a legal determination about those datasets' terms.

### Mashup section model

The mashup studio vendors the MIT-licensed browser port of [LinkSeg-web](https://github.com/elicwhite/LinkSeg-web) and downloads its approximately 1.5 MB ONNX weights on demand, cached locally in OPFS. The LinkSeg weights are licensed **CC-BY 4.0** and require attribution: M. Buisson, B. McFee, and S. Essid, *Using Pairwise Link Prediction and Graph Attention Networks for Music Structure Analysis*, ISMIR 2024 ([project](https://github.com/morgan76/LinkSeg), [license](https://creativecommons.org/licenses/by/4.0/)). LinkSeg is a section-labeling/ranking aid, not a generative music model; all imported audio remains local.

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
