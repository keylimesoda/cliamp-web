/**
 * Dedicated Web Worker hosting one cliamp ABI 1 Wasm plugin or provider.
 *
 * Synchronous host imports (`cliamp.call`) run safely off the UI/audio thread:
 * - State/config/store/credentials reads come from the worker's synced mirror.
 * - HTTP calls use synchronous XMLHttpRequest (no COOP/COEP required — works
 *   on GitHub Pages and Tesla Chromium).
 * - Side-effect calls (`player.*`, `ui.message`, `store.set`, etc.) are posted
 *   back to the main thread immediately.
 */
import { WasmPluginInstance, type WasmVisualFrame } from "./instance";
import { md5Hex } from "../core/md5";

export interface WorkerSnapshot {
  config: Record<string, string>;
  store: Record<string, unknown>;
  credentials: Record<string, unknown>;
  fs: Record<string, string>;
  player: {
    state: string;
    position: number;
    duration: number;
    volumeDb: number;
    speed: number;
    mono: boolean;
    repeat: "Off" | "All" | "One";
    shuffle: boolean;
    eqPreset: string;
    eqGains: number[];
    streamTitle: string;
    track: Record<string, unknown> | null;
    queue: Record<string, unknown>[];
  };
  theme: Record<string, string>;
}

type WorkerRequest =
  | { id: number; type: "load"; wasmUrl: string; fallbackId?: string; snapshot: WorkerSnapshot }
  | { id: number; type: "sync"; snapshot: Partial<WorkerSnapshot> }
  | { id: number; type: "invoke"; method: string; params: unknown }
  | { id: number; type: "render"; rows: number; cols: number; frameNumber: number; bands: Float32Array }
  | { id: number; type: "close" };

let instance: WasmPluginInstance | null = null;
let snap: WorkerSnapshot = {
  config: {},
  store: {},
  credentials: {},
  fs: {},
  player: {
    state: "stopped",
    position: 0,
    duration: 0,
    volumeDb: 0,
    speed: 1,
    mono: false,
    repeat: "Off",
    shuffle: false,
    eqPreset: "Flat",
    eqGains: new Array(10).fill(0),
    streamTitle: "",
    track: null,
    queue: [],
  },
  theme: {},
};

const MAX_HTTP_BYTES = 1024 * 1024;
const FORBIDDEN_HEADERS = new Set(["user-agent", "host", "origin", "referer", "connection", "content-length"]);

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const capped = bytes.byteLength > MAX_HTTP_BYTES ? bytes.subarray(0, MAX_HTTP_BYTES) : bytes;
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < capped.length; i += chunk) {
    binary += String.fromCharCode(...capped.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function parseHeaders(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (!out[key]) out[key] = [];
    out[key].push(val);
  }
  return out;
}

function syncHttp(method: string, params: Record<string, unknown>): Record<string, unknown> {
  const url = String(params.url ?? "");
  if (!/^https?:\/\//i.test(url)) throw new Error("invalid URL scheme");
  const verb = (method === "http.get" ? "GET" : method === "http.post" ? "POST" : String(params.method ?? "GET")).toUpperCase();
  const binary = params.binary === true;

  const xhr = new XMLHttpRequest();
  xhr.open(verb, url, false); // synchronous inside Worker
  if (binary) xhr.responseType = "arraybuffer";

  const headers = (params.headers && typeof params.headers === "object" ? params.headers : {}) as Record<string, unknown>;
  let hasContentType = false;
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    if (FORBIDDEN_HEADERS.has(low) || low.startsWith("sec-") || low.startsWith("proxy-")) continue;
    const val = Array.isArray(v) ? v.join(", ") : String(v);
    if (low === "content-type") hasContentType = true;
    try { xhr.setRequestHeader(k, val); } catch { /* forbidden header */ }
  }

  let body: string | null = null;
  if (params.json !== undefined && params.json !== null) {
    body = JSON.stringify(params.json);
    if (!hasContentType) xhr.setRequestHeader("Content-Type", "application/json");
  } else if (typeof params.body === "string") {
    body = params.body;
  }

  xhr.send(body);
  const resHeaders = parseHeaders(xhr.getAllResponseHeaders());
  if (binary) {
    const ab = xhr.response instanceof ArrayBuffer ? xhr.response : new ArrayBuffer(0);
    return { status: xhr.status, headers: resHeaders, body: arrayBufferToBase64(ab) };
  }
  const text = typeof xhr.responseText === "string" ? xhr.responseText.slice(0, MAX_HTTP_BYTES) : "";
  return { status: xhr.status, headers: resHeaders, body: text };
}

function emitMain(action: string, payload: unknown): void {
  self.postMessage({ type: "host-event", action, payload });
}

function handleHostCall(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "config":
      return snap.config;
    case "time":
      return Date.now();
    case "theme.get":
      return snap.theme;
    case "crypto.md5":
      return md5Hex(String(params.data ?? ""));

    // HTTP
    case "http.get":
    case "http.post":
    case "http.request":
      return syncHttp(method, params);

    // Store (isolated per plugin)
    case "store.get": {
      const k = String(params.key ?? "");
      return k in snap.store ? snap.store[k] : null;
    }
    case "store.set": {
      const k = String(params.key ?? "");
      snap.store[k] = params.value;
      emitMain("store.set", { key: k, value: params.value });
      return true;
    }
    case "store.delete": {
      const k = String(params.key ?? "");
      delete snap.store[k];
      emitMain("store.delete", { key: k });
      return true;
    }
    case "store.keys":
      return Object.keys(snap.store).sort();
    case "store.clear":
      snap.store = {};
      emitMain("store.clear", {});
      return true;

    // Credentials (isolated per plugin)
    case "credentials.get": {
      const k = String(params.key ?? "");
      return k in snap.credentials ? snap.credentials[k] : null;
    }
    case "credentials.set": {
      const k = String(params.key ?? "");
      snap.credentials[k] = params.value;
      emitMain("credentials.set", { key: k, value: params.value });
      return true;
    }
    case "credentials.delete": {
      const k = String(params.key ?? "");
      delete snap.credentials[k];
      emitMain("credentials.delete", { key: k });
      return true;
    }
    case "credentials.keys":
      return Object.keys(snap.credentials).sort();
    case "credentials.clear":
      snap.credentials = {};
      emitMain("credentials.clear", {});
      return true;

    // Virtual FS (backed by per-plugin localStorage)
    case "fs.exists":
      return String(params.path ?? "") in snap.fs;
    case "fs.read": {
      const p = String(params.path ?? "");
      if (!(p in snap.fs)) throw new Error("file not found");
      return snap.fs[p];
    }
    case "fs.write": {
      const p = String(params.path ?? "");
      const content = String(params.content ?? "");
      snap.fs[p] = content;
      emitMain("fs.write", { path: p, content });
      return true;
    }
    case "fs.append": {
      const p = String(params.path ?? "");
      const content = (snap.fs[p] ?? "") + String(params.content ?? "");
      snap.fs[p] = content;
      emitMain("fs.write", { path: p, content });
      return true;
    }
    case "fs.remove": {
      const p = String(params.path ?? "");
      delete snap.fs[p];
      emitMain("fs.remove", { path: p });
      return true;
    }
    case "fs.listdir":
      return Object.keys(snap.fs).sort();
    case "fs.mkdir":
      return true;
    case "fs.cwd":
      return "/";
    case "fs.abs":
      return String(params.path ?? "");

    // Read-only player/track/queue state
    case "player.get":
      return {
        state: snap.player.state,
        position: snap.player.position,
        duration: snap.player.duration,
        volume: snap.player.volumeDb,
        speed: snap.player.speed,
        mono: snap.player.mono,
        repeat: snap.player.repeat,
        shuffle: snap.player.shuffle,
        eq_preset: snap.player.eqPreset,
        eq_bands: snap.player.eqGains,
        stream_title: snap.player.streamTitle,
      };
    case "player.state":
    case "player.status":
      return snap.player.state;
    case "player.position":
      return snap.player.position;
    case "player.duration":
      return snap.player.duration;
    case "player.volume":
      return snap.player.volumeDb;
    case "player.speed":
      return snap.player.speed;
    case "player.mono":
      return snap.player.mono;
    case "player.repeat":
    case "player.repeat_mode":
      return snap.player.repeat;
    case "player.shuffle":
      return snap.player.shuffle;
    case "player.eq_preset":
      return snap.player.eqPreset;
    case "player.eq_bands":
      return snap.player.eqGains;
    case "player.stream_title":
      return snap.player.streamTitle;
    case "track.get":
    case "track.current":
      return snap.player.track;
    case "track.title":
      return snap.player.track?.title ?? "";
    case "track.artist":
      return snap.player.track?.artist ?? "";
    case "track.album":
      return snap.player.track?.album ?? "";
    case "track.genre":
      return snap.player.track?.genre ?? "";
    case "track.path":
      return snap.player.track?.path ?? "";
    case "track.duration":
      return snap.player.track?.duration ?? 0;
    case "track.album_art_url":
      return snap.player.track?.album_art_url ?? "";
    case "queue.list":
      return snap.player.queue;
    case "queue.count":
      return snap.player.queue.length;
    case "queue.get": {
      const idx = Number(params.index ?? 0);
      return snap.player.queue[idx] ?? null;
    }

    // Mutating player/UI/log calls -> forward to main thread
    case "ui.message":
    case "notify":
    case "log":
    case "publish":
    case "player.next":
    case "player.prev":
    case "player.play_pause":
    case "player.stop":
    case "player.seek":
    case "player.set_volume":
    case "player.set_speed":
    case "player.toggle_mono":
    case "player.set_eq_preset":
    case "player.set_eq_band":
    case "player.set_stream_format": {
      const codec = String(params.codec ?? "");
      const sampleRate = Number(params.sample_rate ?? 0);
      const bitDepth = Number(params.bit_depth ?? 0);
      const bitrate = Number(params.bitrate ?? 0);
      if (
        codec.length > 16 ||
        !Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1_536_000 ||
        !Number.isFinite(bitDepth) || bitDepth < 0 || bitDepth > 64 ||
        !Number.isFinite(bitrate) || bitrate < 0 || bitrate > 100_000
      ) {
        throw new Error("invalid stream format");
      }
      emitMain("player.set_stream_format", {
        codec,
        sample_rate: Math.trunc(sampleRate),
        bit_depth: Math.trunc(bitDepth),
        bitrate: Math.trunc(bitrate),
      });
      return true;
    }
    case "browser.open": {
      const url = String(params.url ?? "");
      if (!/^https?:\/\//i.test(url)) throw new Error("invalid browser url");
      emitMain("browser.open", { url });
      return true;
    }
    case "player.set_stream_title":
      emitMain(method, params);
      return true;

    case "keymap.bind":
    case "keymap.unbind":
    case "sleep":
      return true;
    default:
      throw new Error(`unsupported host method "${method}"`);
  }
}

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    switch (msg.type) {
      case "load": {
        snap = msg.snapshot;
        const res = await fetch(msg.wasmUrl);
        if (!res.ok) throw new Error(`fetch ${msg.wasmUrl}: HTTP ${res.status}`);
        const bytes = await res.arrayBuffer();
        instance?.close();
        instance = await WasmPluginInstance.create(bytes, handleHostCall, {
          fallbackId: msg.fallbackId,
          onLog: (stream, text) => emitMain("log", { level: stream === "stderr" ? "error" : "info", message: text.trim() }),
        });
        self.postMessage({ id: msg.id, ok: true, result: instance.manifest });
        break;
      }
      case "sync": {
        snap = { ...snap, ...msg.snapshot };
        self.postMessage({ id: msg.id, ok: true, result: true });
        break;
      }
      case "invoke": {
        if (!instance) throw new Error("plugin not loaded");
        const result = instance.invoke(msg.method, msg.params);
        self.postMessage({ id: msg.id, ok: true, result });
        break;
      }
      case "render": {
        if (!instance) {
          self.postMessage({ id: msg.id, ok: true, result: null });
          break;
        }
        const frame: WasmVisualFrame | null = instance.render(msg.rows, msg.cols, msg.frameNumber, msg.bands);
        if (frame && frame.kind === "cells") {
          self.postMessage(
            { id: msg.id, ok: true, result: frame },
            [frame.runes.buffer, frame.fg.buffer, frame.bg.buffer] as unknown as StructuredSerializeOptions,
          );
        } else {
          self.postMessage({ id: msg.id, ok: true, result: frame });
        }
        break;
      }
      case "close": {
        instance?.close();
        instance = null;
        self.postMessage({ id: msg.id, ok: true, result: true });
        break;
      }
    }
  } catch (e) {
    self.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
