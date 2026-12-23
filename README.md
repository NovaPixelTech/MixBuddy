# MixBuddy — Your AI DJ

MixBuddy is a modern, browser-based DJ mix creator. Import your local audio library and it automatically builds a **beat-matched, DJ-style set** — not just a concatenated playlist.

Everything runs **locally in your browser**: no uploads, no servers, no accounts.

## What it does

- **Import anything** — drag & drop MP3, WAV, M4A, AAC, FLAC, OGG, AIFF, WMA (any format your browser can decode), from multiple files at once.
- **Beatmap & music analysis** — for every track it extracts BPM, precise beat grid & phase, energy envelope, drop / intro / outro points, brightness and a mood label.
- **Clever, non-random sequencing** — three intelligent strategies arrange your tracks into a musical arc:
  - **Club** — energy build-up, peak around 70%, cool-down, with BPM continuity smoothing
  - **Smooth** — gradual tempo & atmosphere flow
  - **Energetic** — starts with a hook, peaks early and stays high
- **Real DJ transitions** — adjacent tracks are tempo-matched with subtle playback-rate adjustment (±8%), entry points snap to the incoming beat grid so downbeats lock onto the outgoing beat grid, and equal-power crossfades combine with EQ/filter sweeps (bass swap on blends, filter opening on the intro, filter closing on the outro).
- **Intro & outro parts** — configurable intro and outro durations with dedicated filter movements.
- **Visual set map** — energy curve, transition markers, beat counts and full timeline.
- **Live playback & MP3 export** — preview and download your finished 192 kbps MP3 mix.

## Tech stack

React 19 + TypeScript + Vite, Web Audio API (`AudioContext`, `OfflineAudioContext`, `BiquadFilterNode`, `DynamicsCompressorNode`), `music-tempo` for tempo induction, `@breezystack/lamejs` for MP3 mastering.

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
