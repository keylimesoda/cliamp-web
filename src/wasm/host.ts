/**
 * Main-thread manager for upstream cliamp ABI 1 Wasm plugins & providers.
 *
 * Replaces src/lua/* with real isolated Web Workers executing compiled
 * upstream .wasm binaries from public/plugins/.
 */
import type { WasmManifest, WasmSetup } from "./manifest";
import type { WasmVisualFrame } from "./instance";
import type { WorkerSnapshot } from "./worker";

export interface BundledPluginEntry {
  id: string;
  file: string;
  size: number;
  sha256: string;
  manifest: WasmManifest;
  setup?: WasmSetup;
}

export interface PluginInfo {
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  loaded: boolean;
  error?: string;
  permissions: string[];
  events: string[];
  visualizer: boolean;
  isProvider: boolean;
  fields: WasmManifest["fields"];
  setup?: WasmSetup;
  manifest: WasmManifest;
}

export interface WasmHostBridge {
  getPlayerSnapshot(): WorkerSnapshot["player"];
  getThemeSnapshot(): Record<string, string>;
  control(method: string, params: Record<string, unknown>): void;
}

export interface HostMessage {
  text: string;
  at: number;
}

const ENABLED_KEY = "cliamp-web:plugins-enabled";
const CFG_PREFIX = "cliamp-web:plugin-cfg:";
const STORE_PREFIX = "cliamp-web:wasm-store:";
const CRED_PREFIX = "cliamp-web:wasm-creds:";
const FS_PREFIX = "cliamp-web:wasm-fs:";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* quota */ }
}

/** Fallback index used when index.json is unavailable (e.g. unit tests without fetch). */
const FALLBACK_ENTRIES: BundledPluginEntry[] = [
  {
    id: "auto-eq",
    file: "plugins/auto-eq.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "auto-eq", name: "auto-eq", version: "1.0.0",
      description: "Select an EQ preset by genre",
      permissions: ["control"], events: ["track.change"], commands: [], fields: [],
    },
  },
  {
    id: "now-playing",
    file: "plugins/now-playing.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "now-playing", name: "now-playing", version: "1.1.0",
      description: "Show notifications and write the current song to status storage.",
      permissions: ["fs", "notify"], events: ["track.change", "playback.state", "app.quit"], commands: [],
      fields: [{ key: "path", label: "Status file" }],
    },
  },
  {
    id: "status-messages",
    file: "plugins/status-messages.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "status-messages", name: "status-messages", version: "1.0.0",
      description: "Surface playback and scrobble status messages.",
      permissions: [], events: ["app.start", "track.change", "playback.state", "track.scrobble"], commands: [], fields: [],
    },
  },
  {
    id: "webhook",
    file: "plugins/webhook.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "webhook", name: "webhook", version: "1.0.0",
      description: "POST track updates to a configured webhook URL.",
      permissions: ["http"], events: ["track.change"], commands: [],
      fields: [{ key: "url", label: "Webhook URL" }],
    },
  },
  {
    id: "spectrum",
    file: "plugins/spectrum.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "spectrum", name: "Prism", version: "1.0.0",
      description: "Upstream Rust spectrum visualizer plugin.",
      permissions: [], events: [], commands: ["ping"], fields: [],
      visualizer: true, bands: 64,
    },
  },
  {
    id: "skull",
    file: "plugins/skull.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "skull", name: "Skull", version: "1.0.0",
      description: "A neon skull in code rain. Bass opens its jaw. Each beat sends a scan line down its face.",
      permissions: [], events: ["playback.state"], commands: ["test"],
      fields: [{ key: "palette", label: "Skull color" }, { key: "rain", label: "Code rain" }],
      visualizer: true, bands: 64,
    },
  },
  {
    id: "block-burst",
    file: "plugins/block-burst.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "block-burst", name: "block-burst", version: "2.0.0",
      description: "Stereo step meter: nested LED tiers burst outward from a center divider, one frequency range per tier.",
      permissions: [], events: [], commands: [], fields: [],
      visualizer: true,
    },
  },
  {
    id: "hack-the-gibson",
    file: "plugins/hack-the-gibson.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "hack-the-gibson", name: "Hack the Gibson", version: "1.0.0",
      description: "Flight through a city of glass towers",
      permissions: ["keymap"], events: ["app.start", "playback.state"], commands: ["theme"],
      fields: [
        { key: "theme", label: "Theme" },
        { key: "theme_key", label: "Theme key" },
        { key: "speed", label: "Flight speed" },
        { key: "pulse", label: "Pulse on the beat" },
      ],
      visualizer: true,
    },
  },
  {
    id: "jellyfish",
    file: "plugins/jellyfish.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "jellyfish", name: "Jellyfish", version: "1.0.0",
      description: "A jellyfish that swims to the beat",
      permissions: ["keymap"], events: ["app.start", "playback.state"], commands: ["theme"],
      fields: [
        { key: "theme", label: "Theme" },
        { key: "theme_key", label: "Theme key" },
        { key: "pulse", label: "Pulse on the beat" },
        { key: "tentacles", label: "Tentacles" },
        { key: "company", label: "Small jellies" },
      ],
      visualizer: true,
    },
  },
  {
    id: "wormhole",
    file: "plugins/wormhole.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "wormhole", name: "Wormhole", version: "2.0.0",
      description: "Wireframe tunnel that flies one ring per beat",
      permissions: [], events: ["playback.state"], commands: [],
      fields: [
        { key: "dim", label: "Wall and far rings" },
        { key: "text", label: "Near rings" },
        { key: "beat", label: "Kick waves" },
        { key: "hot", label: "Hard hits" },
      ],
      visualizer: true,
    },
  },
  {
    id: "led-burst",
    file: "plugins/led-burst.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "led-burst", name: "led-burst", version: "2.0.0",
      description: "Stereo LED matrix that bursts outward from a center divider, with green / yellow / red tiers and peak hold.",
      permissions: [], events: [], commands: [], fields: [],
      visualizer: true,
    },
  },
  {
    id: "vu-meter",
    file: "plugins/vu-meter.wasm",
    size: 0,
    sha256: "",
    manifest: {
      abi: 1, id: "vu-meter", name: "vu-meter", version: "2.1.0",
      description: "Ten analog-needle VU meters, one per spectrum band.",
      permissions: [], events: [], commands: ["ping"], fields: [],
      visualizer: true,
    },
  },
];

interface ManagedWorker {
  entry: BundledPluginEntry;
  worker: Worker | null;
  loading: Promise<void> | null;
  enabled: boolean;
  loaded: boolean;
  error?: string;
  nextReqId: number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
}

export class WasmPluginHost {
  private bridge: WasmHostBridge | null = null;
  private entries = new Map<string, ManagedWorker>();
  private messageSubs = new Set<(m: HostMessage) => void>();
  private logSubs = new Set<(m: HostMessage) => void>();
  private changeSubs = new Set<() => void>();
  private enabledMap: Record<string, boolean> = {};
  private initialized = false;

  attachBridge(b: WasmHostBridge): void {
    this.bridge = b;
  }

  onMessage(fn: (m: HostMessage) => void): () => void {
    this.messageSubs.add(fn);
    return () => this.messageSubs.delete(fn);
  }

  onLog(fn: (m: HostMessage) => void): () => void {
    this.logSubs.add(fn);
    return () => this.logSubs.delete(fn);
  }

  onChange(fn: () => void): () => void {
    this.changeSubs.add(fn);
    return () => this.changeSubs.delete(fn);
  }

  private emitMessage(text: string): void {
    const m = { text, at: Date.now() };
    for (const fn of this.messageSubs) fn(m);
  }

  private emitLog(id: string, text: string): void {
    const m = { text: `[${id}] ${text}`, at: Date.now() };
    for (const fn of this.logSubs) fn(m);
  }

  private notifyChange(): void {
    for (const fn of this.changeSubs) fn();
  }

  /** Fetch public/plugins/index.json and register bundled Wasm plugins/providers. */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.enabledMap = readJson<Record<string, boolean>>(ENABLED_KEY, {});

    let bundled: BundledPluginEntry[] = FALLBACK_ENTRIES;
    try {
      if (typeof fetch === "function" && typeof document !== "undefined") {
        const url = new URL("plugins/index.json", document.baseURI).href;
        const res = await fetch(url);
        if (res.ok) {
          const data = (await res.json()) as { plugins?: BundledPluginEntry[] };
          if (Array.isArray(data.plugins) && data.plugins.length > 0) {
            bundled = data.plugins;
          }
        }
      }
    } catch {
      // Keep fallback entries in offline/test environments.
    }

    for (const entry of bundled) {
      const mf = entry.manifest;
      mf.permissions = Array.isArray(mf.permissions) ? mf.permissions : [];
      mf.events = Array.isArray(mf.events) ? mf.events : [];
      mf.commands = Array.isArray(mf.commands) ? mf.commands : [];
      mf.fields = Array.isArray(mf.fields) ? mf.fields : [];
      const isProvider = Boolean(mf.provider);
      const defaultEnabled = !isProvider; // hook/viz plugins enabled by default; providers lazy-load on use
      const enabled = entry.id in this.enabledMap ? this.enabledMap[entry.id] : defaultEnabled;
      this.entries.set(entry.id, {
        entry,
        worker: null,
        loading: null,
        enabled,
        loaded: false,
        nextReqId: 1,
        pending: new Map(),
      });
    }
    this.notifyChange();
  }

  listPlugins(): PluginInfo[] {
    return Array.from(this.entries.values())
      .filter((m) => !m.entry.manifest.provider)
      .map((m) => this.toInfo(m));
  }

  listProviders(): PluginInfo[] {
    return Array.from(this.entries.values())
      .filter((m) => Boolean(m.entry.manifest.provider))
      .map((m) => this.toInfo(m));
  }

  getInfo(id: string): PluginInfo | undefined {
    const m = this.entries.get(id);
    return m ? this.toInfo(m) : undefined;
  }

  private toInfo(m: ManagedWorker): PluginInfo {
    const mf = m.entry.manifest;
    return {
      id: mf.id,
      name: mf.name || mf.id,
      version: mf.version,
      description: mf.description,
      enabled: m.enabled,
      loaded: m.loaded,
      error: m.error,
      permissions: mf.permissions,
      events: mf.events,
      visualizer: Boolean(mf.visualizer),
      isProvider: Boolean(mf.provider),
      fields: mf.fields,
      setup: m.entry.setup ?? mf.setup,
      manifest: mf,
    };
  }

  getConfig(id: string): Record<string, string> {
    return readJson<Record<string, string>>(`${CFG_PREFIX}${id}`, {});
  }

  setConfig(id: string, cfg: Record<string, string>): void {
    writeJson(`${CFG_PREFIX}${id}`, cfg);
    const m = this.entries.get(id);
    if (m?.worker && m.loaded) {
      void this.rpc(m, { type: "sync", snapshot: { config: cfg } }, 5000).catch(() => {});
    }
    this.notifyChange();
  }

  getCredentials(id: string): Record<string, unknown> {
    return readJson<Record<string, unknown>>(`${CRED_PREFIX}${id}`, {});
  }

  setCredentials(id: string, creds: Record<string, unknown>): void {
    writeJson(`${CRED_PREFIX}${id}`, creds);
    const m = this.entries.get(id);
    if (m?.worker && m.loaded) {
      void this.rpc(m, { type: "sync", snapshot: { credentials: creds } }, 5000).catch(() => {});
    }
  }

  clearCredentials(id: string): void {
    try { localStorage.removeItem(`${CRED_PREFIX}${id}`); } catch { /* ignore */ }
    const m = this.entries.get(id);
    if (m?.worker && m.loaded) {
      void this.rpc(m, { type: "sync", snapshot: { credentials: {} } }, 5000).catch(() => {});
    }
  }

  setEnabled(id: string, on: boolean): void {
    const m = this.entries.get(id);
    if (!m) return;
    m.enabled = on;
    this.enabledMap[id] = on;
    writeJson(ENABLED_KEY, this.enabledMap);
    if (!on) {
      this.terminateWorker(m);
    }
    this.notifyChange();
  }

  private buildSnapshot(id: string): WorkerSnapshot {
    return {
      config: this.getConfig(id),
      store: readJson<Record<string, unknown>>(`${STORE_PREFIX}${id}`, {}),
      credentials: this.getCredentials(id),
      fs: readJson<Record<string, string>>(`${FS_PREFIX}${id}`, {}),
      player: this.bridge?.getPlayerSnapshot() ?? {
        state: "stopped", position: 0, duration: 0, volumeDb: 0, speed: 1, mono: false,
        repeat: "Off", shuffle: false, eqPreset: "Flat", eqGains: new Array(10).fill(0),
        streamTitle: "", track: null, queue: [],
      },
      theme: this.bridge?.getThemeSnapshot() ?? {},
    };
  }

  private terminateWorker(m: ManagedWorker): void {
    if (m.worker) {
      m.worker.terminate();
      m.worker = null;
    }
    m.loaded = false;
    m.loading = null;
    for (const p of m.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("plugin stopped"));
    }
    m.pending.clear();
  }

  private handleWorkerEvent(id: string, action: string, payload: Record<string, unknown>): void {
    switch (action) {
      case "ui.message": {
        const text = String(payload.text ?? "");
        if (text) this.emitMessage(text);
        break;
      }
      case "notify": {
        const title = String(payload.title ?? "");
        const body = String(payload.body ?? "");
        const line = [title, body].filter(Boolean).join(" — ");
        if (line) this.emitMessage(line);
        break;
      }
      case "log": {
        const msg = String(payload.message ?? "");
        if (msg) this.emitLog(id, msg);
        break;
      }
      case "store.set": {
        const store = readJson<Record<string, unknown>>(`${STORE_PREFIX}${id}`, {});
        store[String(payload.key ?? "")] = payload.value;
        writeJson(`${STORE_PREFIX}${id}`, store);
        break;
      }
      case "store.delete": {
        const store = readJson<Record<string, unknown>>(`${STORE_PREFIX}${id}`, {});
        delete store[String(payload.key ?? "")];
        writeJson(`${STORE_PREFIX}${id}`, store);
        break;
      }
      case "store.clear":
        writeJson(`${STORE_PREFIX}${id}`, {});
        break;
      case "credentials.set": {
        const creds = readJson<Record<string, unknown>>(`${CRED_PREFIX}${id}`, {});
        creds[String(payload.key ?? "")] = payload.value;
        writeJson(`${CRED_PREFIX}${id}`, creds);
        break;
      }
      case "credentials.delete": {
        const creds = readJson<Record<string, unknown>>(`${CRED_PREFIX}${id}`, {});
        delete creds[String(payload.key ?? "")];
        writeJson(`${CRED_PREFIX}${id}`, creds);
        break;
      }
      case "credentials.clear":
        writeJson(`${CRED_PREFIX}${id}`, {});
        break;
      case "fs.write": {
        const fsData = readJson<Record<string, string>>(`${FS_PREFIX}${id}`, {});
        fsData[String(payload.path ?? "")] = String(payload.content ?? "");
        writeJson(`${FS_PREFIX}${id}`, fsData);
        break;
      }
      case "fs.remove": {
        const fsData = readJson<Record<string, string>>(`${FS_PREFIX}${id}`, {});
        delete fsData[String(payload.path ?? "")];
        writeJson(`${FS_PREFIX}${id}`, fsData);
        break;
      }
      default:
        this.bridge?.control(action, payload);
        break;
    }
  }

  private async ensureLoaded(m: ManagedWorker): Promise<void> {
    if (m.loaded && m.worker) return;
    if (m.loading) return m.loading;
    if (typeof Worker === "undefined") {
      throw new Error("Web Workers unavailable in this environment");
    }

    m.loading = (async () => {
      const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
      m.worker = worker;
      worker.onmessage = (ev: MessageEvent) => {
        const data = ev.data as { type?: string; id?: number; ok?: boolean; result?: unknown; error?: string; action?: string; payload?: Record<string, unknown> };
        if (data.type === "host-event" && data.action) {
          this.handleWorkerEvent(m.entry.id, data.action, data.payload ?? {});
          return;
        }
        if (typeof data.id === "number") {
          const req = m.pending.get(data.id);
          if (!req) return;
          m.pending.delete(data.id);
          clearTimeout(req.timer);
          if (data.ok) req.resolve(data.result);
          else req.reject(new Error(data.error ?? "wasm error"));
        }
      };
      worker.onerror = (err) => {
        m.error = err.message || "worker crashed";
        this.emitLog(m.entry.id, `worker error: ${m.error}`);
        this.terminateWorker(m);
        this.notifyChange();
      };

      const wasmUrl = new URL(m.entry.file, document.baseURI).href;
      await this.rpc(m, {
        type: "load",
        wasmUrl,
        fallbackId: m.entry.id,
        snapshot: this.buildSnapshot(m.entry.id),
      }, 15_000);
      m.loaded = true;
      m.error = undefined;
      this.notifyChange();
    })();

    try {
      await m.loading;
    } catch (e) {
      m.error = e instanceof Error ? e.message : String(e);
      this.terminateWorker(m);
      this.notifyChange();
      throw e;
    } finally {
      m.loading = null;
    }
  }

  private rpc<T = unknown>(m: ManagedWorker, payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!m.worker) {
        reject(new Error("worker not running"));
        return;
      }
      const id = m.nextReqId++;
      const timer = setTimeout(() => {
        m.pending.delete(id);
        this.terminateWorker(m);
        reject(new Error(`plugin ${m.entry.id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      m.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      m.worker.postMessage({ ...payload, id });
    });
  }

  /** Invoke a method on a specific plugin or provider (lazy-loads the worker). */
  async invoke<T = unknown>(id: string, method: string, params: unknown = {}, timeoutMs = 30_000): Promise<T> {
    const m = this.entries.get(id);
    if (!m) throw new Error(`unknown wasm plugin "${id}"`);
    await this.ensureLoaded(m);
    if (this.bridge) {
      await this.rpc(m, {
        type: "sync",
        snapshot: {
          player: this.bridge.getPlayerSnapshot(),
          theme: this.bridge.getThemeSnapshot(),
        },
      }, 5000);
    }
    return this.rpc<T>(m, { type: "invoke", method, params }, timeoutMs);
  }

  /** Render one frame of a Wasm visualizer plugin (50ms budget). */
  async renderVisualizer(id: string, rows: number, cols: number, frameNumber: number, bands: Float32Array): Promise<WasmVisualFrame | null> {
    const m = this.entries.get(id);
    if (!m || !m.enabled || !m.entry.manifest.visualizer) return null;
    await this.ensureLoaded(m);
    return this.rpc<WasmVisualFrame | null>(m, { type: "render", rows, cols, frameNumber, bands }, 250);
  }

  /** Broadcast an upstream lifecycle event to all enabled plugins subscribed to it. */
  dispatch(event: string, payload: unknown = {}): void {
    if (typeof Worker === "undefined") return;
    for (const m of this.entries.values()) {
      if (!m.enabled || m.entry.manifest.provider) continue;
      if (!(m.entry.manifest.events ?? []).includes(event)) continue;
      void this.invoke(m.entry.id, event, payload, 5000).catch((e) => {
        this.emitLog(m.entry.id, `${event}: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
  }
}

export const wasmHost = new WasmPluginHost();
