/**
 * Player store — the glue between the audio engine, playlist model,
 * providers, and React UI (zustand).
 *
 * The AudioEngine is the single source of truth for playback state,
 * volume, speed, mono, and EQ; the store mirrors it via engine.subscribe.
 * The Playlist model owns queue/shuffle/repeat. Providers resolve tracks
 * to playable sources. Settings and a resume snapshot persist to
 * localStorage so the app can pick up where the driver left off.
 */
import { create } from "zustand";
import {
  AudioEngine,
  SPEED_MAX,
  SPEED_MIN,
} from "../core/audio/engine";
import {
  clearMediaSession,
  updateMediaSession,
  type MediaSessionHandlers,
} from "../core/audio/mediasession";
import { resolveArtworkUrl, scrubTrackSecrets } from "../core/artwork";
import { fetchRelayIcyMeta, isRelayActive } from "../core/relay";
import { clampDb, EQ_BANDS_HZ, EQ_PRESET_CYCLE, presetGains } from "../core/eq";
import { Playlist } from "../core/playlist";
import { readPlaybackSession, type PlaybackSession } from "../core/session";
import { isTrack } from "../core/types";
import type {
  PlaybackState,
  RepeatMode,
  ResolvedSource,
  ShuffleMode,
  Track,
} from "../core/types";
import { resolveTrack } from "../providers/registry";
import { useHistoryStore } from "./history";
import { navidromeBrowse } from "../providers/navidrome";
import { useServers } from "./servers";
import { useListening } from "./listening";
import { findProgress, isSpokenTrack, listeningKey, resumePosition } from "../core/listening";
import { PlaybackRecovery, type RecoveryStatus } from "../core/audio/recovery";
import { UnsupportedStreamFormatError } from "../core/audio/stream-error";
import { probeReplayGain, type ReplayGainMode } from "../core/replaygain";

// ---- module singletons (not reactive) --------------------------------
let engine: AudioEngine | null = null;
let playlist: Playlist | null = null;
let posTimer: number | null = null;
let scrobbled = false;
let playGeneration = 0;
let preloadGeneration = 0;
let wantsPlayback = false;
let transitioning = false;
let lastPosition = 0;
let lastAdvanceAt = Date.now();
let stableSince = Date.now();
let recoveryPosition = 0;
let playbackStarted = false;
let icyPollTimer: ReturnType<typeof setTimeout> | null = null;
let icyPollAbort: AbortController | null = null;

function stopIcyMetaPolling(): void {
  if (icyPollTimer !== null) {
    clearTimeout(icyPollTimer);
    icyPollTimer = null;
  }
  icyPollAbort?.abort();
  icyPollAbort = null;
}

function startIcyMetaPolling(track: Track, resolvedUrl: string, generation: number): void {
  stopIcyMetaPolling();
  if (!isRelayActive() || track.provider !== "radio" || !track.live) return;
  const insecure = track.providerMeta?.sslError === 1;
  const poll = async () => {
    if (generation !== playGeneration || !wantsPlayback) return;
    if (!engine || engine.isSoftwareAudio()) return;
    const ctrl = new AbortController();
    icyPollAbort = ctrl;
    const meta = await fetchRelayIcyMeta(resolvedUrl, { insecure, signal: ctrl.signal });
    if (ctrl.signal.aborted || generation !== playGeneration || !wantsPlayback) return;
    if (meta?.streamTitle) {
      const cur = usePlayerStore.getState().track;
      if (cur && cur.path === track.path && cur.streamTitle !== meta.streamTitle) {
        engine.updateTrack(track.path, { streamTitle: meta.streamTitle });
        syncMediaSession();
      }
    }
    icyPollTimer = setTimeout(() => { void poll(); }, 20_000);
  };
  icyPollTimer = setTimeout(() => { void poll(); }, 2_500);
}

function startingHttpRadio(track: Track | null): boolean {
  if (isRelayActive()) return false;
  return !playbackStarted && !!track?.live && track.provider === "radio" && /^http:\/\//i.test(track.path);
}

function stopWithPlaybackError(error: string): void {
  wantsPlayback = false;
  stopIcyMetaPolling();
  recovery.stop();
  engine?.pause();
  setState({ error, recovery: null, state: "paused" });
}

function online(): boolean { return typeof navigator === "undefined" || navigator.onLine !== false; }
const recovery = new PlaybackRecovery({
  online,
  status: (status) => setState({ recovery: status, ...(status ? { state: "buffering" } : {}) }),
  maxAttempts: () => startingHttpRadio(usePlayerStore.getState().track) ? 1 : 5,
  exhausted: () => stopWithPlaybackError(
    startingHttpRadio(usePlayerStore.getState().track) ? "HTTPS unavailable" : "Playback unavailable",
  ),
  reconnect: async () => {
    const track = usePlayerStore.getState().track;
    if (!track || !wantsPlayback) return;
    const generation = ++playGeneration;
    transitioning = true;
    engine!.pause();
    engine!.clearPreload();
    const position = track.live ? 0 : recoveryPosition;
    try {
      await deadline((async () => {
        const src = await resolveTrack(track);
        if (generation !== playGeneration || !wantsPlayback) return;
        await engine!.load(track, src, position);
      })(), startingHttpRadio(track) ? 8000 : undefined);
      if (generation !== playGeneration || !wantsPlayback) return;
      playbackStarted = true;
      engine!.startTick();
      lastPosition = position; lastAdvanceAt = stableSince = Date.now();
      setState({ state: engine!.snapshot().state, error: null, position, seekable: engine!.isSeekable() });
      syncMediaSession();
      void armNextGapless();
    } catch (e) {
      if (generation !== playGeneration || !wantsPlayback) return;
      if (!playbackStarted && e instanceof UnsupportedStreamFormatError) {
        stopWithPlaybackError(e.message);
        return;
      }
      engine!.pause();
      throw e;
    } finally { if (generation === playGeneration) transitioning = false; }
  },
});

async function deadline<T>(operation: Promise<T>, timeoutMs = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Connection timed out")), timeoutMs);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function connectionFailed(message: string): void {
  if (!wantsPlayback) return;
  const s = usePlayerStore.getState();
  const activePosition = engine?.snapshot().track?.path === s.track?.path ? engine?.getPosition() : s.position;
  recoveryPosition = s.track?.live ? 0 : (activePosition !== undefined && Number.isFinite(activePosition) ? activePosition : recoveryPosition);
  stableSince = Date.now();
  recovery.request(message);
}

function saveProgress(ended = false): void {
  const s = usePlayerStore.getState();
  if (!s.track || !engine || engine.snapshot().track?.path !== s.track.path) return;
  if (!ended && s.state === "stopped") return;
  useListening.getState().record(s.track, engine.getPosition(), engine.getDuration() || s.track.durationSecs || 0, ended);
}

export function getEngine(): AudioEngine | null {
  return engine;
}
export function getPlaylist(): Playlist | null {
  return playlist;
}

// ---- persistence -----------------------------------------------------
const SETTINGS_KEY = "cliamp-web:settings";
const RESUME_KEY = "cliamp-web:resume";
const SESSION_KEY = "cliamp-web:session";

function validEqGains(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length !== EQ_BANDS_HZ.length
    || !value.every((gain) => typeof gain === "number" && Number.isFinite(gain))) return null;
  return value.map(clampDb);
}

interface PersistedSettings {
  volumeDb?: number;
  speed?: number;
  spokenSpeed?: number;
  mono?: boolean;
  eqGains?: number[];
  eqPreset?: string;
  customEqGains?: number[] | null;
  shuffle?: ShuffleMode;
  repeat?: RepeatMode;
  theme?: string;
  replayGainMode?: ReplayGainMode;
}
interface PersistedResume {
  track: Track;
  position: number;
  at: number;
}

function readJson<T>(key: string): T | null {
  try {
    const s = localStorage.getItem(key);
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
}
function writeJson(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // storage full / unavailable — non-fatal
    return false;
  }
}

function persistSettings(): void {
  const s = usePlayerStore.getState();
  writeJson(SETTINGS_KEY, {
    volumeDb: s.volumeDb,
    speed: s.speed,
    spokenSpeed: s.spokenSpeed,
    mono: s.mono,
    eqGains: s.eqGains,
    eqPreset: s.eqPreset,
    customEqGains: s.customEqGains,
    shuffle: s.shuffle,
    repeat: s.repeat,
    theme: s.theme,
    replayGainMode: s.replayGainMode,
  } satisfies PersistedSettings);
}
function persistSession(): void {
  const eng = engine;
  const s = usePlayerStore.getState();
  if (!s.booted || !playlist) return;
  saveProgress();
  const track = s.track ?? playlist.currentTrack ?? null;
  const active = !transitioning && s.state !== "stopped" && eng?.snapshot().track?.path === track?.path;
  const position = active ? eng!.getPosition() : s.position;
  const duration = active ? eng!.getDuration() : s.duration || track?.durationSecs || 0;
  const plState = playlist.exportState();
  const saved = writeJson(SESSION_KEY, {
    version: 1,
    playlist: { ...plState, tracks: plState.tracks.map(scrubTrackSecrets) },
    track: track ? scrubTrackSecrets(track) : null,
    position: !track || track.live || track.stream || !Number.isFinite(position) ? 0 : Math.max(0, position),
    duration: Number.isFinite(duration) ? Math.max(0, duration) : 0,
    at: Date.now(),
  } satisfies PlaybackSession);
  if (saved) {
    try { localStorage.removeItem(RESUME_KEY); } catch { /* unavailable */ }
  }
}

export interface StreamFormat {
  codec?: string;
  sampleRate?: number;
  bitDepth?: number;
  bitrate?: number;
}

export const SLEEP_TIMER_STEPS = [0, 15, 30, 45, 60, 90] as const;

let sleepTimerId: ReturnType<typeof setTimeout> | null = null;
let ratingGen = 0;

// ---- store shape -----------------------------------------------------
export interface PlayerState {
  booted: boolean;
  // playback
  track: Track | null;
  /** Ephemeral plugin display override; never persisted with the track. */
  streamTitleOverride: string | null;
  /** Ephemeral plugin stream format override (v3.0 player.set_stream_format). */
  streamFormat: StreamFormat | null;
  state: PlaybackState;
  position: number;
  duration: number;
  seekable: boolean;
  // settings
  volumeDb: number;
  muted: boolean;
  sleepMinutes: number;
  sleepUntil: number | null;
  replayGainDb: number;
  replayGainMode: ReplayGainMode;
  speed: number;
  spokenSpeed: number;
  mono: boolean;
  eqGains: number[];
  eqPreset: string;
  customEqGains: number[] | null;
  dspAvailable: boolean;
  theme: string;
  // playlist
  tracks: Track[];
  currentDisplay: number; // display index of current, -1 if none
  shuffle: ShuffleMode;
  repeat: RepeatMode;
  queueCount: number;
  queueEntries: { track: Track; displayPos: number }[];
  recovery: RecoveryStatus | null;
  // ui
  error: string | null;
  ratingBusy: boolean;

  // actions
  boot: () => Promise<void>;
  loadPlaylist: (tracks: Track[], startDisplay?: number, autoplay?: boolean) => Promise<void>;
  playDisplay: (pos: number) => Promise<void>;
  playTrack: (track: Track, startAtSec?: number) => Promise<void>;
  retry: () => Promise<void>;
  enqueueTrack: (track: Track) => Promise<void>;
  /** Append as given; optional queueing goes after existing queue entries. No autoplay. */
  appendTracks: (tracks: Track[], queue?: boolean) => Promise<void>;
  queueRemove: (index: number) => void;
  queueMove: (from: number, to: number) => void;
  queueClear: () => void;
  removeTrack: (displayPos: number) => void;
  moveTrack: (from: number, to: number) => void;
  undoPlaylist: () => void;
  play: () => Promise<void>;
  pause: () => void;
  stop: () => void;
  toggle: () => Promise<void>;
  seek: (sec: number) => void;
  seekRelative: (seconds: number) => void;
  next: () => Promise<void>;
  prev: () => Promise<void>;
  setVolume: (db: number) => void;
  setMuted: (muted: boolean) => void;
  setSleep: (minutes: number) => void;
  cycleSleep: () => void;
  setReplayGainDb: (db: number) => void;
  setReplayGainMode: (mode: ReplayGainMode) => void;
  setSpeed: (s: number) => void;
  setMono: (on: boolean) => void;
  setEqGains: (gains: number[]) => void;
  saveCustomEq: () => void;
  applyPreset: (name: string) => void;
  cyclePreset: (direction?: 1 | -1) => void;
  reversePlaylist: () => void;
  setTrackRating: (rating: number) => Promise<void>;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  queueToggle: (displayPos: number) => void;
  setTheme: (name: string) => void;
  setStreamTitle: (title: string) => void;
  setStreamFormat: (fmt: StreamFormat | null) => void;
  clearError: () => void;
}

// ---- internal sync helpers (module-level) ----------------------------
function setState(partial: Partial<PlayerState>): void {
  usePlayerStore.setState(partial);
}

function indexOfTrack(pl: Playlist, track: Track): number {
  for (let i = 0; i < pl.count; i++) {
    if (pl.track(i)?.path === track.path) return i;
  }
  return -1;
}

function syncPlaylistUI(): void {
  const pl = playlist;
  if (!pl) return;
  setState({
    tracks: pl.displayOrder().map((i) => pl.track(i)!),
    currentDisplay: pl.currentIndex === -1 ? -1 : pl.displayAt(pl.currentIndex),
    shuffle: pl.shuffle,
    repeat: pl.repeat,
    queueCount: pl.queueCount,
    queueEntries: pl.queueIndices().map((i) => ({ track: pl.track(i)!, displayPos: pl.displayAt(i) })),
  });
  persistSession();
}

function syncMediaSession(): void {
  const s = usePlayerStore.getState();
  if (!s.track) {
    clearMediaSession();
    return;
  }
  const handlers: MediaSessionHandlers = {
    play: () => void usePlayerStore.getState().play(),
    pause: () => usePlayerStore.getState().pause(),
    stop: () => usePlayerStore.getState().stop(),
    next: () => void usePlayerStore.getState().next(),
    prev: () => void usePlayerStore.getState().prev(),
  };
  if (s.seekable) {
    handlers.seekForward = () => usePlayerStore.getState().seekRelative(isSpokenTrack(s.track) ? 30 : 10);
    handlers.seekBackward = () => usePlayerStore.getState().seekRelative(isSpokenTrack(s.track) ? -15 : -10);
    handlers.seekTo = (t: number) => usePlayerStore.getState().seek(t);
  }
  const mediaTrack = {
    ...s.track,
    artUrl: resolveArtworkUrl(s.track.artUrl),
    ...(s.streamTitleOverride && !s.track.streamTitle?.trim() ? { streamTitle: s.streamTitleOverride } : {}),
  };
  const posState = s.seekable && s.duration > 0
    ? { duration: s.duration, playbackRate: s.track.live ? 1 : s.speed, position: s.position }
    : null;
  updateMediaSession(mediaTrack, s.state, handlers, posState);
}

function startPositionPolling(): void {
  if (posTimer !== null) window.clearInterval(posTimer);
  posTimer = window.setInterval(() => {
    const eng = engine;
    if (!eng || !eng.snapshot().track) return;
    const s = usePlayerStore.getState();
    if (transitioning) return;
    const pos = eng.getPosition();
    const dur = eng.getDuration();
    if (pos !== s.position || dur !== s.duration) {
      setState({ position: pos, duration: dur, seekable: eng.isSeekable() });
    }
    if (wantsPlayback && !transitioning && !s.recovery) {
      const now = Date.now();
      if (pos > lastPosition + 0.05 || pos < lastPosition - 1) {
        lastPosition = pos; recoveryPosition = pos; lastAdvanceAt = now;
        if (now - stableSince >= 10000) recovery.stable();
      } else if ((s.track?.live || s.track?.stream) && s.state === "playing") {
        // Some live media clocks sit still while the browser keeps playing.
        lastAdvanceAt = now;
      } else if (now - lastAdvanceAt >= 12000) {
        connectionFailed("Playback stalled");
        lastAdvanceAt = now;
      }
    }
    const cur = s.track;
    // Scrobble once a finite track passes 50% (cliamp parity).
    if (
      cur &&
      !scrobbled &&
      !cur.stream &&
      !cur.live &&
      dur > 0 &&
      pos >= dur * 0.5
    ) {
      scrobbled = true;
      useHistoryStore.getState().record(cur);
    }
  }, 250);
}

/** Index of the track that would play next, without advancing. */
function nextTrackIndex(): number {
  const pl = playlist;
  if (!pl || pl.currentIndex === -1) return -1;
  return pl.peekNextIndex();
}

/** Preload the next finite track for gapless playback (no-op for streams). */
async function armNextGapless(): Promise<void> {
  const eng = engine;
  const pl = playlist;
  if (!eng || !pl) return;
  const generation = ++preloadGeneration;
  eng.clearPreload();
  if (isSpokenTrack(usePlayerStore.getState().track)) return;
  if (usePlayerStore.getState().track?.path !== pl.currentTrack?.path) return;
  const idx = nextTrackIndex();
  if (idx === -1) return;
  const next = pl.track(idx);
  if (!next || next.live || isSpokenTrack(next)) return;
  try {
    const src = await resolveTrack(next);
    if (generation === preloadGeneration && src.seekable && !src.direct) eng.armGapless(next, src.url, src.headers);
  } catch {
    // gapless preload is best-effort; playback continues without it
  }
}

async function playSource(track: Track, src: ResolvedSource, startAtSec: number, generation: number): Promise<void> {
  const eng = engine!;
  try {
    await deadline(eng.load(track, src, startAtSec), startingHttpRadio(track) ? 8000 : undefined);
    eng.startTick();
  } catch (e) {
    if (generation !== playGeneration) return;
    if (e instanceof UnsupportedStreamFormatError) {
      transitioning = false;
      stopWithPlaybackError(e.message);
    } else if (e instanceof DOMException && e.name === "NotAllowedError") {
      transitioning = false;
      wantsPlayback = false; recovery.stop(); setState({ error: "Tap Play to start audio", state: "paused" });
      eng.pause();
    } else {
      // A failed load can emit `pause` synchronously. Keep it classified as
      // part of this transition so it cannot cancel the recovery we are about
      // to request below.
      eng.pause();
      transitioning = false;
      connectionFailed(e instanceof Error ? e.message : "Playback failed");
    }
    return;
  }
  if (generation !== playGeneration) return;
  playbackStarted = true;
  transitioning = false;
  lastPosition = recoveryPosition = startAtSec;
  lastAdvanceAt = stableSince = Date.now();
  const previous = findProgress(useListening.getState().entries, track);
  if (previous?.completed && startAtSec === 0) useListening.getState().restart(track);
  scrobbled = false;
  const pl = playlist!;
  const curIdx = pl.currentIndex;
  if (curIdx !== -1 && pl.track(curIdx)?.path !== track.path) {
    const disp = pl.displayAt(indexOfTrack(pl, track));
    if (disp !== -1) pl.playDisplay(disp);
  }
  syncPlaylistUI();
  setState({
    track,
    state: eng.snapshot().state,
    position: startAtSec,
    duration: eng.getDuration(),
    seekable: eng.isSeekable(),
  });
  syncMediaSession();
  startIcyMetaPolling(track, src.url, generation);
  void armNextGapless();
  persistSession();

  // Apply ReplayGain 2.0 normalization via upstream Go Core when enabled.
  eng.setReplayGainDb?.(0);
  const rgMode = usePlayerStore.getState().replayGainMode;
  if (rgMode !== "off" && !track.live && !track.stream) {
    void probeReplayGain(src.url, rgMode, 0).then((res) => {
      if (generation === playGeneration && res.ok) eng.setReplayGainDb?.(res.db);
    });
  }
}

function onVisibility(): void {
  if (document.visibilityState === "hidden") persistSession();
}

export const usePlayerStore = create<PlayerState>()((set, get) => ({
  booted: false,
  track: null,
  streamTitleOverride: null,
  streamFormat: null,
  state: "stopped",
  position: 0,
  duration: 0,
  seekable: false,
  volumeDb: 0,
  muted: false,
  sleepMinutes: 0,
  sleepUntil: null,
  replayGainDb: 0,
  replayGainMode: "off",
  speed: 1,
  spokenSpeed: 1,
  mono: false,
  eqGains: new Array(10).fill(0),
  eqPreset: "Flat",
  customEqGains: null,
  dspAvailable: true,
  theme: "winamp",
  tracks: [],
  currentDisplay: -1,
  shuffle: "off",
  repeat: "off",
  queueCount: 0,
  queueEntries: [],
  recovery: null,
  error: null,
  ratingBusy: false,

  async boot() {
    if (get().booted) return;
    playlist = new Playlist();
    engine = new AudioEngine({
      onTrackEnd: (promoted) => {
        // The gapless buffer (if any) is now the playing track.
        saveProgress(true);
        recovery.stop();
        const eng = engine!;
        const now = eng.snapshot().track;
        if (promoted && now && playlist) {
          // Advance through the model so a play-next entry is consumed once.
          playlist.next();
          scrobbled = false;
          syncPlaylistUI();
          setState({ track: now, streamTitleOverride: null, position: 0, duration: eng.getDuration(), seekable: eng.isSeekable() });
          persistSession();
          void armNextGapless();
          syncMediaSession();
        } else if (playlist && (playlist.currentTrack?.path !== now?.path
          ? Boolean(playlist.currentTrack) : playlist.next())) {
          syncPlaylistUI();
          void get().playTrack(playlist!.currentTrack!, 0);
        } else {
          // natural end with nothing preloaded
          wantsPlayback = false;
          setState({ state: "stopped", position: 0, streamTitleOverride: null });
          clearMediaSession();
          persistSession();
        }
      },
      onError: connectionFailed,
    });
    let previousEngineState: PlaybackState = "stopped";
    engine.subscribe((s) => {
      const stateChanged = s.state !== previousEngineState;
      const becamePaused = s.state === "paused" && previousEngineState !== "paused";
      previousEngineState = s.state;
      const externalPause = becamePaused && wantsPlayback && !transitioning;
      if (externalPause) { wantsPlayback = false; recovery.stop(); saveProgress(); }
      set({
        state: s.state,
        track: s.track ?? get().track,
        volumeDb: s.volumeDb,
        muted: s.muted,
        replayGainDb: s.replayGainDb,
        speed: s.speed,
        mono: s.mono,
        eqGains: s.eqGains,
        dspAvailable: s.dspAvailable,
      });
      if (stateChanged) syncMediaSession();
      if (externalPause) persistSession();
    });

    // restore persisted settings
    const saved = readJson<PersistedSettings>(SETTINGS_KEY);
    if (saved) {
      const shuffle = saved.shuffle === "on" ? "on" : "off";
      const repeat = saved.repeat === "all" || saved.repeat === "one" ? saved.repeat : "off";
      const savedSpeed = saved.spokenSpeed ?? saved.speed;
      const spokenSpeed = typeof savedSpeed === "number" && Number.isFinite(savedSpeed)
        ? Math.min(SPEED_MAX, Math.max(SPEED_MIN, savedSpeed)) : 1;
      const gains = validEqGains(saved.eqGains) ?? new Array(EQ_BANDS_HZ.length).fill(0);
      const custom = validEqGains(saved.customEqGains)
        ?? (saved.eqPreset === "Custom" && saved.customEqGains === undefined ? validEqGains(saved.eqGains) : null);
      set({
        volumeDb: saved.volumeDb ?? 0,
        speed: saved.speed ?? 1,
        spokenSpeed,
        mono: saved.mono ?? false,
        eqGains: gains,
        eqPreset: saved.eqPreset ?? "Flat",
        replayGainMode: saved.replayGainMode === "track" || saved.replayGainMode === "album" ? saved.replayGainMode : "off",
        customEqGains: custom,
        shuffle,
        repeat,
        theme: saved.theme ?? "winamp",
      });
      engine.setVolumeDb(saved.volumeDb ?? 0);
      engine.setSpeed(saved.speed ?? 1);
      engine.setMono(saved.mono ?? false);
      engine.setEqGains(gains);
      playlist.setShuffle(shuffle);
      playlist.setRepeat(repeat);
    }
    // Restore the exact session without resolving sources or starting audio.
    const session = readPlaybackSession(readJson<unknown>(SESSION_KEY));
    if (session && playlist.restoreState(session.playlist)) {
      set({ track: session.track ?? playlist.currentTrack ?? null, state: "stopped", position: session.position, duration: session.duration });
    } else {
      // Upgrade the old single-track bookmark. Keep it until a session save succeeds.
      const resume = readJson<PersistedResume>(RESUME_KEY);
      if (resume && isTrack(resume.track) && Number.isFinite(resume.position) && resume.position >= 0) {
        playlist.load([resume.track]);
        set({ track: resume.track, state: "stopped", position: resume.track.live || resume.track.stream ? 0 : resume.position, duration: resume.track.durationSecs || 0 });
      }
    }

    syncPlaylistUI();
    startPositionPolling();
    window.setInterval(persistSession, 5000);
    window.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", persistSession);
    window.addEventListener("pagehide", persistSession);
    window.addEventListener("online", () => { if (wantsPlayback && get().recovery) recovery.request("Connection restored"); });

    set({ booted: true });
    persistSession();
  },

  async loadPlaylist(tracks, startDisplay = 0, autoplay = true) {
    const st = get();
    if (!st.booted) await st.boot();
    ++preloadGeneration;
    engine?.clearPreload();
    playlist!.load(tracks, startDisplay);
    syncPlaylistUI();
    if (autoplay) {
      const t = playlist!.currentTrack;
      if (t) await get().playTrack(t);
    }
  },

  async playDisplay(pos) {
    if (!get().booted) await get().boot();
    const pl = playlist!;
    const t = pl.track(pl.indexAtDisplay(pos));
    if (t) {
      saveProgress();
      pl.playDisplay(pos);
      syncPlaylistUI();
      await get().playTrack(t);
    }
  },

  async playTrack(track, startAtSec) {
    saveProgress();
    stopIcyMetaPolling();
    wantsPlayback = true;
    playbackStarted = false;
    recovery.start();
    transitioning = true;
    const generation = ++playGeneration;
    const st = get();
    if (!st.booted) await st.boot();
    ++preloadGeneration;
    engine!.pause();
    engine!.clearPreload();
    engine!.setSpeed(isSpokenTrack(track) ? get().spokenSpeed : 1);
    // Create/resume the context while the initiating touch still has activation.
    const initialized = track.provider === "podcast" ? Promise.resolve() : engine!.init();
    const start = startAtSec ?? resumePosition(findProgress(useListening.getState().entries, track));
    recoveryPosition = start;
    const current = get();
    const streamTitleOverride = current.track?.path === track.path && !track.streamTitle?.trim()
      ? current.streamTitleOverride
      : null;
    const streamFormat = current.track?.path === track.path ? current.streamFormat : null;
    set({ error: null, track, position: start, state: "buffering", streamTitleOverride, streamFormat });
    persistSession();
    let src: ResolvedSource;
    try {
      [src] = await deadline(Promise.all([resolveTrack(track), initialized]));
    } catch (e) {
      if (generation !== playGeneration) return;
      transitioning = false;
      connectionFailed(e instanceof Error ? e.message : "Could not resolve source");
      return;
    }
    if (generation !== playGeneration) return;
    await playSource(track, src, start, generation);
  },

  async play() {
    const st = get();
    if (!st.booted) await st.boot();
    if (st.track?.provider === "radio" && (st.error || st.track.live)) { await get().retry(); return; }
    const eng = engine!;
    wantsPlayback = true;
    recovery.start();
    lastAdvanceAt = stableSince = Date.now();
    if (eng.snapshot().track) {
      try {
        await deadline(eng.play());
        syncMediaSession();
      } catch (e) {
        if (e instanceof DOMException && e.name === "NotAllowedError") { wantsPlayback = false; recovery.stop(); set({ error: "Tap Play to start audio" }); }
        else connectionFailed(e instanceof Error ? e.message : "Playback failed");
      }
      return;
    }
    // No active engine track: resolve the restored identity afresh on this tap.
    if (!st.track && playlist?.currentTrack) { await get().next(); return; }
    if (!st.track) { wantsPlayback = false; recovery.stop(); return; }
    if (listeningKey(st.track)) { await get().playTrack(st.track); return; }
    await get().playTrack(st.track, st.track.live || st.track.stream ? 0 : st.position);
  },

  async retry() {
    const track = get().track;
    if (track) await get().playTrack(track, track.live ? 0 : recoveryPosition);
  },

  pause() {
    saveProgress();
    stopIcyMetaPolling();
    wantsPlayback = false;
    recovery.stop();
    transitioning = false;
    ++playGeneration;
    engine?.pause();
    set({ state: "paused" });
    syncMediaSession();
    persistSession();
  },

  stop() {
    saveProgress();
    stopIcyMetaPolling();
    wantsPlayback = false;
    recovery.stop();
    transitioning = false;
    ++playGeneration;
    engine?.stop();
    set({ state: "stopped", position: 0, streamTitleOverride: null });
    clearMediaSession();
    persistSession();
  },

  async toggle() {
    if (wantsPlayback) get().pause();
    else await get().play();
  },

  seek(sec) {
    const eng = engine;
    if (!eng || !eng.isSeekable() || !Number.isFinite(sec) || transitioning) return;
    sec = Math.max(0, Math.min(sec, Math.max(0, eng.getDuration() - 0.1)));
    eng.seek(sec);
    lastPosition = recoveryPosition = sec;
    lastAdvanceAt = Date.now();
    void armNextGapless();
    set({ position: sec });
    syncMediaSession();
    persistSession();
  },

  seekRelative(seconds) {
    const eng = engine;
    if (!eng || !Number.isFinite(seconds) || get().track?.live || get().track?.stream) return;
    get().seek(eng.getPosition() + seconds);
  },

  async next() {
    if (!get().booted) await get().boot();
    const pl = playlist!;
    saveProgress();
    if ((pl.currentTrack?.path !== get().track?.path && !pl.queueCount) ? Boolean(pl.currentTrack) : pl.skip()) {
      const t = pl.currentTrack!;
      syncPlaylistUI();
      await get().playTrack(t);
    } else {
      get().pause(); set({ state: "stopped" }); clearMediaSession();
    }
  },

  async prev() {
    if (!get().booted) await get().boot();
    const pl = playlist!;
    if (pl.prev()) {
      const t = pl.currentTrack!;
      syncPlaylistUI();
      await get().playTrack(t);
    }
  },

  setVolume(db) {
    engine?.setVolumeDb(db);
    persistSettings();
  },
  setMuted(muted) {
    set({ muted });
    engine?.setMuted(muted);
  },
  setSleep(minutes) {
    if (sleepTimerId) {
      clearTimeout(sleepTimerId);
      sleepTimerId = null;
    }
    const mins = Math.max(0, Math.trunc(minutes));
    if (mins <= 0) {
      set({ sleepMinutes: 0, sleepUntil: null });
      return;
    }
    const until = Date.now() + mins * 60_000;
    set({ sleepMinutes: mins, sleepUntil: until });
    sleepTimerId = setTimeout(() => {
      sleepTimerId = null;
      set({ sleepMinutes: 0, sleepUntil: null });
      const st = get();
      if (st.state === "playing" || st.state === "buffering") st.pause();
    }, mins * 60_000);
  },
  cycleSleep() {
    const cur = get().sleepMinutes;
    const idx = SLEEP_TIMER_STEPS.indexOf(cur as (typeof SLEEP_TIMER_STEPS)[number]);
    const next = SLEEP_TIMER_STEPS[(idx + 1) % SLEEP_TIMER_STEPS.length];
    get().setSleep(next);
  },
  setReplayGainDb(db) {
    engine?.setReplayGainDb(db);
  },
  setReplayGainMode(mode) {
    set({ replayGainMode: mode });
    if (mode === "off") engine?.setReplayGainDb(0);
    persistSettings();
  },
  setSpeed(s) {
    if (!Number.isFinite(s)) return;
    s = Math.min(SPEED_MAX, Math.max(SPEED_MIN, s));
    if (isSpokenTrack(get().track)) set({ spokenSpeed: s });
    engine?.setSpeed(s);
    persistSettings();
  },
  setMono(on) {
    engine?.setMono(on);
    persistSettings();
  },
  setEqGains(gains) {
    const valid = validEqGains(gains);
    if (!valid) return;
    engine?.setEqGains(valid);
    set({ eqGains: valid, eqPreset: "Custom" });
    persistSettings();
  },
  saveCustomEq() {
    set({ customEqGains: [...get().eqGains], eqPreset: "Custom" });
    persistSettings();
  },
  applyPreset(name) {
    const g = name === "Custom" ? get().customEqGains : presetGains(name);
    if (!g) return;
    engine?.setEqGains([...g]);
    set({ eqGains: [...g], eqPreset: name });
    persistSettings();
  },
  cyclePreset(direction = 1) {
    const current = get().eqPreset;
    const i = EQ_PRESET_CYCLE.findIndex((p) => p.toLowerCase() === current.toLowerCase());
    const nextName = i === -1 ? "Flat" : EQ_PRESET_CYCLE[(i + direction + EQ_PRESET_CYCLE.length) % EQ_PRESET_CYCLE.length];
    get().applyPreset(nextName);
  },
  reversePlaylist() {
    playlist?.reverse();
    syncPlaylistUI();
    void armNextGapless();
  },
  async setTrackRating(rating) {
    const track = get().track;
    if (!track || track.provider !== "navidrome") return;
    const config = useServers.getState().getConfig("navidrome");
    const pl = playlist;
    const gen = ++ratingGen;
    set({ ratingBusy: true, error: null });
    try {
      await navidromeBrowse.setRating(track, rating);
      // Upstream b6625b03: ignore stale/superseded rating writes so the latest
      // successful rating always wins.
      if (gen !== ratingGen) return;
      if (config !== useServers.getState().getConfig("navidrome")) return;
      if (pl === playlist) { pl?.updateTrack(track.path, { rating }); syncPlaylistUI(); }
      engine?.updateTrack(track.path, { rating });
      if (get().track?.path === track.path) set({ track: { ...get().track!, rating } });
    } catch (e) {
      if (gen === ratingGen && get().track?.path === track.path) {
        set({ error: e instanceof Error ? e.message : "Rating failed" });
      }
    } finally {
      if (gen === ratingGen) set({ ratingBusy: false });
    }
  },
  toggleShuffle() {
    playlist?.setShuffle(get().shuffle === "on" ? "off" : "on");
    syncPlaylistUI();
    void armNextGapless();
    persistSettings();
  },
  cycleRepeat() {
    playlist?.cycleRepeat();
    syncPlaylistUI();
    void armNextGapless();
    persistSettings();
  },
  queueToggle(displayPos) {
    playlist?.queueToggle(displayPos);
    syncPlaylistUI();
    void armNextGapless();
  },
  async appendTracks(tracks, queue = false) {
    if (!tracks.length) return;
    if (!get().booted) await get().boot();
    const pl = playlist!;
    const start = pl.add(tracks);
    if (queue) tracks.forEach((_, i) => pl.queueToggle(pl.displayAt(start + i)));
    if (!get().track) set({ track: pl.currentTrack ?? null });
    syncPlaylistUI(); void armNextGapless();
  },
  async enqueueTrack(track) {
    if (!get().booted) await get().boot();
    let index = indexOfTrack(playlist!, track);
    if (index < 0) index = playlist!.add([track]);
    playlist!.enqueueNext(playlist!.displayAt(index));
    syncPlaylistUI(); void armNextGapless();
  },
  queueRemove(index) { playlist?.queueRemove(index); syncPlaylistUI(); void armNextGapless(); },
  queueMove(from, to) { playlist?.queueMove(from, to); syncPlaylistUI(); void armNextGapless(); },
  queueClear() { playlist?.queueClear(); syncPlaylistUI(); void armNextGapless(); },
  removeTrack(pos) { playlist?.removeDisplay(pos); syncPlaylistUI(); void armNextGapless(); },
  moveTrack(from, to) {
    try { playlist?.moveDisplay(from, to); syncPlaylistUI(); void armNextGapless(); }
    catch (e) { set({ error: e instanceof Error ? e.message : "Could not move track" }); }
  },
  undoPlaylist() { playlist?.undo(); syncPlaylistUI(); void armNextGapless(); },
  setTheme(name) {
    set({ theme: name });
    persistSettings();
  },
  setStreamTitle(title) {
    const track = get().track;
    if (!(track?.live || track?.stream) || track.streamTitle?.trim() || typeof title !== "string") return;
    const override = title.trim() ? title : null;
    if (override === get().streamTitleOverride) return;
    set({ streamTitleOverride: override });
    syncMediaSession();
  },
  setStreamFormat(fmt) {
    if (!fmt || (!fmt.codec && !fmt.sampleRate && !fmt.bitDepth && !fmt.bitrate)) {
      if (get().streamFormat !== null) set({ streamFormat: null });
      return;
    }
    set({ streamFormat: fmt });
  },
  clearError() {
    set({ error: null });
  },
}));
