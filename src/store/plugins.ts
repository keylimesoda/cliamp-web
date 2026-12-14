/**
 * Plugin store — boots the browser Wasm ABI 1 plugin host, loads bundled
 * upstream .wasm plugins, bridges player/history/theme state, dispatches
 * upstream lifecycle events, and persists toggles & plugin config.
 */
import { create } from "zustand";
import { wasmHost, type HostMessage, type PluginInfo } from "../wasm/host";
import { usePlayerStore } from "./player";
import { useHistoryStore } from "./history";
import { THEMES } from "../themes/engine";
import { resolveArtworkUrl } from "../core/artwork";
import type { Track } from "../core/types";

interface PluginStoreState {
  ready: boolean;
  plugins: PluginInfo[];
  status: string | null;
  logs: string[];
  init: () => Promise<void>;
  toggle: (id: string) => void;
  getConfig: (id: string) => Record<string, string>;
  setConfig: (id: string, cfg: Record<string, string>) => void;
}

let statusTimer: ReturnType<typeof setTimeout> | null = null;
const MAX_LOGS = 60;

function timeStamp(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function toUpstreamTrack(t: Track | null): Record<string, unknown> | null {
  if (!t) return null;
  return {
    title: t.title,
    artist: t.artist ?? "",
    album: t.album ?? "",
    genre: t.genre ?? "",
    path: t.path,
    year: t.year ?? 0,
    track_number: t.trackNumber ?? 0,
    duration: t.durationSecs ?? 0,
    stream: !!t.stream,
    live: !!t.live,
    album_art_url: resolveArtworkUrl(t.artUrl) ?? "",
  };
}

function repeatLabel(r: "off" | "all" | "one"): "Off" | "All" | "One" {
  return r === "all" ? "All" : r === "one" ? "One" : "Off";
}

export const usePluginStore = create<PluginStoreState>()((set, get) => ({
  ready: false,
  plugins: [],
  status: null,
  logs: [],

  async init() {
    if (get().ready) return;

    wasmHost.attachBridge({
      getPlayerSnapshot() {
        const s = usePlayerStore.getState();
        const t = s.track;
        return {
          state: s.state,
          position: s.position,
          duration: s.duration,
          volumeDb: s.volumeDb,
          speed: s.speed,
          mono: s.mono,
          repeat: repeatLabel(s.repeat),
          shuffle: s.shuffle === "on",
          eqPreset: s.eqPreset,
          eqGains: [...s.eqGains],
          streamTitle: t?.streamTitle?.trim() || s.streamTitleOverride || "",
          track: toUpstreamTrack(t),
          queue: s.tracks.map((tr) => toUpstreamTrack(tr)!),
        };
      },
      getThemeSnapshot() {
        const themeName = usePlayerStore.getState().theme;
        const c = THEMES[themeName] ?? THEMES.winamp;
        return {
          name: themeName,
          bg: c.bg,
          accent: c.accent,
          bright_fg: c.brightFg,
          fg: c.fg,
          green: c.green,
          yellow: c.yellow,
          red: c.red,
        };
      },
      control(method, params) {
        const st = usePlayerStore.getState();
        switch (method) {
          case "player.next": void st.next(); break;
          case "player.prev": void st.prev(); break;
          case "player.play_pause": void st.toggle(); break;
          case "player.stop": st.stop(); break;
          case "player.toggle_mono": st.setMono(!st.mono); break;
          case "player.set_volume": {
            const db = Number(params.db ?? params.volume);
            if (Number.isFinite(db)) st.setVolume(db);
            break;
          }
          case "player.set_speed": {
            const speed = Number(params.speed ?? params.ratio);
            if (Number.isFinite(speed)) st.setSpeed(speed);
            break;
          }
          case "player.seek": {
            const delta = Number(params.seconds ?? params.delta ?? params.offset);
            if (Number.isFinite(delta)) st.seek(st.position + delta);
            break;
          }
          case "player.set_stream_title":
            st.setStreamTitle(String(params.title ?? ""));
            break;
          case "player.set_stream_format": {
            const codec = String(params.codec ?? "").trim() || undefined;
            const sampleRate = Number(params.sample_rate ?? 0) || undefined;
            const bitDepth = Number(params.bit_depth ?? 0) || undefined;
            const bitrate = Number(params.bitrate ?? 0) || undefined;
            st.setStreamFormat(
              codec || sampleRate || bitDepth || bitrate
                ? { codec, sampleRate, bitDepth, bitrate }
                : null,
            );
            break;
          }
          case "browser.open": {
            const url = String(params.url ?? "");
            if (/^https?:\/\//i.test(url) && typeof window !== "undefined") {
              window.open(url, "_blank", "noopener,noreferrer");
            }
            break;
          }
          case "player.set_eq_preset": {
            const name = String(params.name ?? params.preset ?? "");
            if (Array.isArray(params.bands) && params.bands.length === 10) {
              st.setEqGains(params.bands.map(Number));
            } else if (name) {
              st.applyPreset(name);
            }
            break;
          }
          case "player.set_eq_band": {
            // Upstream ABI 1 uses 1-based band indexing (1..10).
            const band = Math.floor(Number(params.band)) - 1;
            const gain = Number(params.db ?? params.gain);
            if (band >= 0 && band < st.eqGains.length && Number.isFinite(gain)) {
              const gains = [...st.eqGains];
              gains[band] = gain;
              st.setEqGains(gains);
            }
            break;
          }
        }
      },
    });

    wasmHost.onMessage((m: HostMessage) => {
      set({ status: m.text });
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => set({ status: null }), 4000);
    });
    wasmHost.onLog((m: HostMessage) => {
      const line = `[${timeStamp(m.at)}] ${m.text}`;
      set((s) => ({ logs: [...s.logs.slice(-(MAX_LOGS - 1)), line] }));
    });
    wasmHost.onChange(() => set({ plugins: wasmHost.listPlugins() }));

    await wasmHost.init();

    // Wire player lifecycle events to upstream Wasm plugins.
    let lastPath: string | null = null;
    let lastState = "";
    let lastStreamTitle = "";
    let lastVol = usePlayerStore.getState().volumeDb;
    let lastMuted = usePlayerStore.getState().muted;
    let lastEqPreset = usePlayerStore.getState().eqPreset;
    let lastMode = `${usePlayerStore.getState().shuffle}:${usePlayerStore.getState().repeat}`;
    let lastQueueLen = usePlayerStore.getState().queueCount;

    usePlayerStore.subscribe((s) => {
      const p = s.track?.path ?? null;
      const trackData = toUpstreamTrack(s.track);
      if (p && p !== lastPath) {
        lastPath = p;
        wasmHost.dispatch("track.change", trackData ?? {});
      }
      const streamTitle = s.track?.streamTitle?.trim() || s.streamTitleOverride || "";
      if (s.state !== lastState || streamTitle !== lastStreamTitle) {
        const prevState = lastState;
        lastState = s.state;
        lastStreamTitle = streamTitle;
        wasmHost.dispatch("playback.state", {
          ...(trackData ?? {}),
          status: s.state,
          stream_title: streamTitle,
          position: s.position,
        });
        if (s.state === "stopped" && prevState && prevState !== "stopped") {
          wasmHost.dispatch("playback.stop", trackData ?? {});
        }
      }
      if (s.volumeDb !== lastVol || s.muted !== lastMuted) {
        lastVol = s.volumeDb;
        lastMuted = s.muted;
        wasmHost.dispatch("player.volume", { volume: s.volumeDb, muted: s.muted });
      }
      if (s.eqPreset !== lastEqPreset) {
        lastEqPreset = s.eqPreset;
        wasmHost.dispatch("player.eq", { preset: s.eqPreset, bands: s.eqGains });
      }
      const modeKey = `${s.shuffle}:${s.repeat}`;
      if (modeKey !== lastMode) {
        lastMode = modeKey;
        wasmHost.dispatch("player.mode", { shuffle: s.shuffle === "on", repeat: repeatLabel(s.repeat) });
      }
      if (s.queueCount !== lastQueueLen) {
        lastQueueLen = s.queueCount;
        wasmHost.dispatch("queue.change", { count: s.queueCount });
      }
    });

    let lastHistoryLen = useHistoryStore.getState().entries.length;
    let lastHistoryAt = useHistoryStore.getState().entries[0]?.playedAt ?? 0;
    useHistoryStore.subscribe((hs) => {
      const top = hs.entries[0];
      if (!top) return;
      if (hs.entries.length !== lastHistoryLen || top.playedAt !== lastHistoryAt) {
        lastHistoryLen = hs.entries.length;
        lastHistoryAt = top.playedAt;
        wasmHost.dispatch("track.scrobble", toUpstreamTrack(top.track) ?? {});
      }
    });

    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => {
        wasmHost.dispatch("app.quit", {});
      });
    }

    set({ ready: true, plugins: wasmHost.listPlugins() });
    wasmHost.dispatch("app.start", {});
  },

  toggle(id: string) {
    const p = wasmHost.getInfo(id);
    if (!p) return;
    wasmHost.setEnabled(id, !p.enabled);
    set({ plugins: wasmHost.listPlugins() });
  },

  getConfig(id: string) {
    return wasmHost.getConfig(id);
  },

  setConfig(id: string, cfg: Record<string, string>) {
    wasmHost.setConfig(id, cfg);
  },
}));
