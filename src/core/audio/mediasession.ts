/**
 * MediaSession integration — the web equivalent of cliamp's MPRIS
 * (IPC recon: docs/recon/ipc.md). Surfaces title/artist/artwork to the
 * car head-unit lock screen and maps hardware/browser media controls
 * (play, pause, stop, next, previous, seek) onto the store.
 */
import type { PlaybackState, Track } from "../types";

export interface MediaSessionHandlers {
  play: () => void;
  pause: () => void;
  stop?: () => void;
  next: () => void;
  prev: () => void;
  /** Optional for finite sources; omit for live streams. */
  seekForward?: () => void;
  seekBackward?: () => void;
  seekTo?: (time: number) => void;
}

export interface MediaPositionState {
  duration: number;
  playbackRate: number;
  position: number;
}

const ALL_ACTIONS: MediaSessionAction[] = [
  "play",
  "pause",
  "stop",
  "nexttrack",
  "previoustrack",
  "seekforward",
  "seekbackward",
  "seekto",
];

/** Split `"Artist - Title"` from a stream title when both sides are non-empty. */
export function splitStreamTitle(raw: string | undefined): { artist: string; title: string } | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const idx = s.indexOf(" - ");
  if (idx <= 0) return null;
  const artist = s.slice(0, idx).trim();
  const title = s.slice(idx + 3).trim();
  if (!artist || !title) return null;
  return { artist, title };
}

/**
 * Update metadata + action handlers + position state. Cheap enough to call on
 * every track/state/seek change. No-op when the API is unavailable.
 */
export function updateMediaSession(
  track: Track | null,
  state: PlaybackState,
  h: MediaSessionHandlers,
  positionState?: MediaPositionState | null,
): void {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  try {
    if (track) {
      const split = splitStreamTitle(track.streamTitle);
      const title = split ? split.title : (track.streamTitle?.trim() || track.title);
      const artist = split ? split.artist : (track.artist ?? track.station ?? "");
      ms.metadata = new MediaMetadata({
        title,
        artist,
        album: track.album ?? "",
        artwork: track.artUrl ? [{ src: track.artUrl }] : [],
      });
    }
    ms.playbackState = state === "playing" ? "playing" : state === "paused" ? "paused" : "none";
    ms.setActionHandler("play", h.play);
    ms.setActionHandler("pause", h.pause);
    ms.setActionHandler("stop", h.stop ?? null);
    ms.setActionHandler("nexttrack", h.next);
    ms.setActionHandler("previoustrack", h.prev);
    ms.setActionHandler("seekforward", h.seekForward ?? null);
    ms.setActionHandler("seekbackward", h.seekBackward ?? null);
    if (h.seekTo) {
      ms.setActionHandler("seekto", (d) => {
        if (d.seekTime !== undefined) h.seekTo!(d.seekTime);
      });
    } else {
      ms.setActionHandler("seekto", null);
    }
    if (typeof ms.setPositionState === "function") {
      if (
        positionState &&
        Number.isFinite(positionState.duration) &&
        positionState.duration > 0 &&
        Number.isFinite(positionState.position) &&
        Number.isFinite(positionState.playbackRate) &&
        positionState.playbackRate > 0
      ) {
        ms.setPositionState({
          duration: positionState.duration,
          playbackRate: positionState.playbackRate,
          position: Math.max(0, Math.min(positionState.position, positionState.duration)),
        });
      } else {
        ms.setPositionState();
      }
    }
  } catch {
    // MediaSession can throw on malformed metadata or unsupported actions in some engines.
  }
}

export function clearMediaSession(): void {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  try {
    ms.metadata = null;
    ms.playbackState = "none";
    for (const action of ALL_ACTIONS) {
      try { ms.setActionHandler(action, null); } catch { /* action may be unsupported */ }
    }
    if (typeof ms.setPositionState === "function") {
      try { ms.setPositionState(); } catch { /* ignore */ }
    }
  } catch {
    // ignore
  }
}
