# MixBuddy — Your AI DJ

MixBuddy is a modern, browser-based **harmonic multi-deck DJ mix creator**. Import your local audio library and it automatically builds a beat-matched, key-matched, layered set — not just a concatenated playlist.

Everything runs **locally in your browser**: no uploads, no servers, no accounts.

## What it does

- **Import anything** — drag & drop MP3, WAV, M4A, AAC, FLAC, OGG, AIFF, WMA (any format your browser can decode), from multiple files at once.
- **Beatmap & music analysis** — for every track it extracts BPM, precise beat grid & phase, energy / low / high envelopes, intro / drop / outro points, brightness and a mood label.
- **Musical key & scale detection** — Krumhansl–Schmuckler chroma correlation identifies the key (major/minor + Camelot notation) of every track. An optimal common key is chosen for the set (or you can lock it to the first track / turn it off), and each deck is transposed to that key with `playbackRate = 2^(semitones/12)` while WSOLA time-stretching independently matches the tempo — so pitch and speed are controlled separately.
- **One shared beat grid** — all decks are phase-aligned to a single target BPM; every entry in-point is snapped to the grid so beats and downbeats line up across all simultaneous layers.
- **5 deterministic mixing styles** — `Club` (energy arc + bass swaps), `Progressive` (slow build & breakdown), `Harmonic` (scale-locked flow), `Peak Time` (high drive, 3–4 decks) and `Smooth` (gentle layered blend).
- **Multi-deck simultaneous layering** — 2 to 4 tracks play at the same time, with configurable density (`2 decks`, `3 decks`, `Up to 4`). A two-pass section planner arranges deck entries/exits from the set's energy arc and each track's own sections, then merges consecutive same-EQ sections into continuous deck runs.
- **Real DJ techniques** — EQ band separation (`bass` / `mid` / `high` / `full`), bass swaps, equal-power crossfades, filter openings on intros and filter closes on outros, all scheduled on an `OfflineAudioContext` with a master compressor.
- **Visual set map & multi-lane timeline** — energy curve with mix-event markers, deck count badges, and a per-track lane view showing exactly when each EQ band plays.
- **Live playback & MP3 export** — preview and download your finished 192 kbps MP3 mix.

## Tech stack

React 19 + TypeScript + Vite, Web Audio API (`AudioContext`, `OfflineAudioContext`, `BiquadFilterNode`, `DynamicsCompressorNode`), `music-tempo` for tempo induction, a module Web Worker running WSOLA for pitch-preserving time stretch, and `@breezystack/lamejs` for MP3 mastering.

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
