# cliamp-web (V2)

**A retro terminal music player, 100% browser-local and touch-first.** Built for a car's in-car browser (Tesla `804×638` landscape, big targets, no keyboard, no backend).

A WebAssembly-powered browser port of [bjarneo/cliamp](https://github.com/bjarneo/cliamp) (tracking `v2.5.0+` @ `b3b5c7dd`):
- **Upstream Go Core (`public/wasm/cliamp-core.wasm`)** — compiles upstream `bjarneo/cliamp`'s Go packages (`external/{plex,navidrome,jellyfin,emby,radio,podcast}`, `resolve/{feed,m3u,pls}`, `lyrics`, `internal/replaygain`, `theme`) directly to `GOOS=js GOARCH=wasm` inside a Web Worker using a clean `go build -overlay` (leaving `third_party/cliamp` pristine).
- **Upstream Wasm ABI 1 Plugin & Provider Host (`src/wasm/*`)** — replaces the old custom Lua VM with isolated Web Workers running upstream compiled `.wasm` modules verbatim: hooks (`auto-eq`, `now-playing`, `status-messages`, `webhook`), Rust `Prism` visualizer (`spectrum.wasm`), and Wasm providers (`cliamp/provider-audiobookshelf`, `cliamp/provider-lyrion`).
- **Tesla Touch UI & Web Audio Engine (`src/core/audio/*`, `src/components/*`, `src/viz/*`)** — 10-band parametric EQ, ReplayGain 2.0 normalization, pitch-preserving playback speed (`0.25×–2×`), mono downmix, stereo L/R analyser tap, HLS + WASM FFmpeg ADTS/AAC radio fallback with ICY `StreamTitle` extraction, MediaSession sync, 34 built-in + Rust `Prism` visualizers, immersive & pure fullscreen modes, and 22 bundled themes.

The pinned upstream commits are recorded in [upstream.json](upstream.json).

**Live: [keylimesoda.github.io/cliamp-web](https://keylimesoda.github.io/cliamp-web/)**

## Credentials and independent status

cliamp-web is an independent, open-source browser music player. It is **not** an official sign-in page for Plex, Navidrome, Jellyfin, Emby, Audiobookshelf, or Lyrion. Plex account linking uses the official `plex.tv/link` flow; other server credentials are entered for a media server chosen by the user. Server URL, password, and token configuration are stored in the browser's `localStorage` on that device (not encrypted by the app), **not** on GitHub Pages or a cliamp-web backend. Persisted favorites, history, playlists, and session snapshots store token-free artwork references rather than embedded server tokens, and every configured server has a **Disconnect** button in **Servers**.

See [docs/site-reputation.md](docs/site-reputation.md) for Google Safe Browsing v5 verification.

## Features

- **Now Playing** — touch transport (prev / play-pause / next), full-56px-hit-target seek bar, 10-band parametric EQ with touch sliders, preset picker & saved custom curve, ReplayGain 2.0 (`Off` / `Track` / `Album` in Settings), mono, shuffle/repeat (with Repeat-One `Next` skip & queued-next play-once parity), queue & saved playlist manager under **MORE → Queue**, and **35 active visualizer modes** (34 built-in + upstream Rust `Prism`, plus `None`) — tap the canvas to cycle, tap **V** for immersive playback, or **PURE** inside immersive mode for zero-chrome fullscreen.
- **Spoken-audio controls** — podcasts and audiobooks get **−15s**, **+30s**, and a **0.5×–2× speed picker** with per-episode/per-file progress, 5-second rewind, and played markers.
- **Session restore** — full playlist, shuffle order, play-next queue, current track, finite position, and repeat mode survive reload.
- **Music sources (100% browser-local)**
  - **Radio** — built-in cliamp channels (live + seekable song lists + listener counts) and Radio Browser (countries, genres/tags, search, directory ordering), with HTTPS upgrade, `hls.js`, WASM ADTS/AAC decoding, and ICY `StreamTitle` extraction.
  - **Podcasts** — Apple top charts, categories, search, direct RSS feed URL entry, newest-300 sorted RSS with CDATA entity decoding & RFC 822 timezone offsets, subscriptions, and native `l`/`L` latest-episode actions.
  - **Self-hosted servers** — all browser-capable servers exposed by native `cliamp`: **Navidrome** (sortable albums incl. `random`, playlists, ratings), **Plex** (`plex.tv/link`, `?download=1` FLAC streaming, `/hubs/search`), **Jellyfin** & **Emby** (powered by upstream Go Core), **Audiobookshelf**, and **Lyrion** (powered by upstream `provider-lyrion.wasm`). All require CORS access from the PWA origin.
- **Favorites & Recently Played** — saved shows, stations, episodes, tracks, and recently played history under **FAVS** (`Saved` / `Recent` tabs).
- **Lyrics** — LRCLIB lookup, query noise cleaning, anchored LRC parsing, live stream-title lookup, `±10s` drift offset, manual scroll preservation, and explicit Retry.
- **Wasm Plugins** — upstream cliamp ABI 1 `.wasm` modules (`auto-eq`, `now-playing`, `status-messages`, `webhook`, `spectrum`/Prism) running in isolated Web Workers with persisted toggles and inline field configuration in **Settings**.
- **Optional Stream Relay (`helper/`)** — self-hosted Go companion (`cliamphelp`) configurable in **Settings** to unlock `http://`-only radio streams (Shoutcast v1 `ICY 200 OK`, custom ports, bare IPs, broken TLS), HLS `.m3u8` URL rewriting, live ICY `StreamTitle` polling on native `<audio>`, non-CORS/HTTP podcast RSS feeds & enclosures, and HTTP artwork while preserving 100% browser-local operation when unconfigured.
- **Themes & offline fonts** — all 22 upstream TOML themes (with dark/light surface elevation & dynamic `theme-color`), self-hosted JetBrains Mono, FreeMono, and Nerd Symbols subset, plus Service Worker caching for `.wasm`/`.ttf`/`.woff2` assets.

## Out of scope (native-only / non-CORS)

Providers that require native binaries, `yt-dlp`, raw TCP sockets (Telegram MTProto), or loopback OAuth / non-CORS third-party APIs (Spotify, YouTube/YouTube Music, SoundCloud, Mixcloud, NetEase, Yandex, Tidal, Bandcamp, iBroadcast, Telegram) cannot run in a zero-backend static browser app.

## Quickstart

Requires Node 22+, Go 1.26+, and Rust (`wasm32-unknown-unknown` target) to rebuild the upstream Wasm binaries from `third_party/`:

```sh
git submodule update --init --recursive
npm ci
npm run build:wasm   # builds upstream Wasm plugins + cliamp-core.wasm
npm test             # vitest (including live Wasm plugin & Go Core tests)
npm run build        # tsc + vite production build → dist/
```

## Architecture

```
third_party/
  cliamp/                   pinned bjarneo/cliamp submodule (pristine)
  provider-audiobookshelf/  pinned cliamp/provider-audiobookshelf submodule
  provider-lyrion/          pinned cliamp/provider-lyrion submodule
go-engine/                  js/wasm Go Core entrypoint + minimal -overlay shims
helper/                     optional self-hosted Go HTTP/CORS stream & feed relay (cliamphelp)
scripts/                    build-wasm-plugins.mjs, build-go-core.mjs, Safe Browsing v5
src/
  wasm/                     ABI 1 Wasm manifest, locked-down WASI preview1, Worker host
  core/                     Web Audio engine, Go Core Worker client, ReplayGain, playlist, lyrics, RSS
  providers/                radio, podcast, navidrome, plex, jellyfin/emby (Go Core), lyrion (Wasm), audiobookshelf
  viz/                      34 canvas modes + 0xff binary-cell Wasm visualizer renderer (Prism)
  store/                    Zustand state + localStorage persistence
  components/               Tesla 804×638 touch UI screens & overlays
public/
  plugins/                  built upstream .wasm plugins + validated index.json
  wasm/                     built cliamp-core.wasm + version-locked wasm_exec.js
```
