# MixBuddy — Your AI DJ

MixBuddy is a modern, browser-based **AI DJ mix creator**. Import your local audio library and it automatically builds a beat-matched, harmonically-matched set with professional DJ phrasing — not just a concatenated playlist.

Everything runs **locally in your browser**: no uploads, no servers, no accounts.

## What it does

- **Import anything** — drag & drop MP3, WAV, M4A, AAC, FLAC, OGG, AIFF, WMA (any format your browser can decode), from multiple files at once.
- **Beatmap & music analysis** — for every track it extracts BPM, precise beat grid & phase, energy / low / high envelopes, intro / drop / outro points, brightness and a mood label.
- **Harmonic, pro DJ sequencing** — tracks are ordered by Camelot-wheel harmony (plus tempo continuity and the style's energy arc). Key transposition is intentionally not used, because WSOLA time-stretch artefacts badly degrade audio quality; harmony matching stays pitch-perfect.
- **One shared beat grid** — a common target BPM is chosen; entry points snap to bar-aligned beats so every transition lines up on the grid.
- **2-deck phrasing, never stacked decks** — each transition is a short, phrase-aligned overlap (4 / 8 / 16 beats selectable) with equal-power crossfades and a smooth EQ bass swap. At most 2 decks are ever audible at once, and only for seconds, so no track is randomly stacked across the whole mix.
- **5 deterministic styles** — `Club` (energy arc + bass swaps), `Progressive` (slow build & breakdown), `Harmonic` (scale-aligned flow), `Peak Time` (high drive, fast blends) and `Smooth` (gentle extended blends).
- **Real DJ techniques** — equal-power crossfades, smooth EQ bass swap (low-end handover on the beat grid), filter opening on intros, filter close on outros, all scheduled on an `OfflineAudioContext`.
- **Clean mastering** — loudness-matched decks, a gentle sub-sonic high-pass, smooth low-pass ramps, glue compression and final peak normalisation to -1 dBFS.
- **Visual set map & lane timeline** — energy curve with mix-event markers, deck count badges, and a per-track lane view.
- **Live playback & MP3 export** — preview and download your finished 256 kbps MP3 mix.

## Tech stack

React 19 + TypeScript + Vite, Web Audio API (`AudioContext`, `OfflineAudioContext`, `BiquadFilterNode`, `DynamicsCompressorNode`), `music-tempo` for tempo induction, a module Web Worker running WSOLA only when the library's tempo spread requires it (kept well under ±4% so no time-stretch artefacts degrade audio), and `@breezystack/lamejs` for MP3 mastering.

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
