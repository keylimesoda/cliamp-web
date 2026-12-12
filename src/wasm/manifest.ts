/**
 * cliamp Wasm ABI 1 manifest parser & validator.
 * Mirrors third_party/cliamp/internal/wasm/manifest.go.
 */

export const CLIAMP_WASM_ABI = 1;
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const ALLOWED_PERMISSIONS = new Set([
  "control", "keymap", "ui", "layout", "image", "http", "websocket",
  "fs", "exec", "notify", "credentials", "library", "provider",
  "browser", "catalog", "telegram",
]);

const ALLOWED_EVENTS = new Set([
  "app.start", "app.quit", "playback.state", "playback.stop",
  "track.change", "track.scrobble", "queue.change", "queue.end",
  "player.seek", "player.volume", "player.mode", "player.eq",
]);

export interface WasmView {
  id: string;
  name: string;
}

export interface WasmField {
  key: string;
  label: string;
  secret?: boolean;
}

export interface WasmProviderSpec {
  album_sort?: WasmView[];
  genre_sort?: WasmView[];
  views?: WasmView[];
  labels?: string[];
  legacy_prefix?: string;
  features?: string[];
  schemes?: string[];
  code_prompt?: string;
}

export interface WasmFieldHint {
  min?: number;
  max?: number;
  help?: string;
  required?: boolean;
  required_unless?: string;
  default?: string;
  choices?: string[];
}

export interface WasmSetup {
  intro?: string;
  needs?: string[];
  next?: string;
  shortcut?: string;
  fields?: Record<string, WasmFieldHint>;
}

export interface WasmManifest {
  abi: number;
  id: string;
  name: string;
  version?: string;
  description?: string;
  permissions: string[];
  events: string[];
  commands: string[];
  keys?: Record<string, string>;
  visualizer?: boolean;
  bands?: number;
  provider?: WasmProviderSpec;
  fields: WasmField[];
  extensions?: string[];
  /** Synthetic flag for import-free Music ABI 1 visualizers (music_vis_abi). */
  music?: boolean;
  setup?: WasmSetup;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export function readWasmManifest(mod: WebAssembly.Module, fallbackId = ""): WasmManifest {
  const exports = new Map(WebAssembly.Module.exports(mod).map((e) => [e.name, e.kind]));
  const imports = WebAssembly.Module.imports(mod);

  const cliampSections = WebAssembly.Module.customSections(mod, "cliamp");
  if (cliampSections.length === 0) {
    if (exports.get("music_vis_abi") === "function") {
      if (imports.length > 0) throw new Error("Music visualizer must not import functions or memory");
      for (const req of ["memory", "music_vis_abi", "music_vis_info", "music_vis_input", "music_vis_resize", "music_vis_frame"]) {
        if (!exports.has(req)) throw new Error(`Music visualizer missing export ${req}`);
      }
      const id = fallbackId || "music-vis";
      return {
        abi: CLIAMP_WASM_ABI,
        id,
        name: id,
        permissions: [],
        events: [],
        commands: [],
        fields: [],
        visualizer: true,
        bands: 64,
        music: true,
      };
    }
    throw new Error("missing cliamp custom section");
  }
  if (cliampSections.length > 1 || cliampSections[0].byteLength > MAX_MANIFEST_BYTES) {
    throw new Error("duplicate or oversized cliamp section");
  }

  const raw = JSON.parse(decoder.decode(cliampSections[0])) as Partial<WasmManifest>;
  if (raw.abi !== CLIAMP_WASM_ABI) {
    throw new Error(`unsupported cliamp ABI ${String(raw.abi)}, need ${CLIAMP_WASM_ABI}`);
  }
  if (!raw.id || !ID_RE.test(raw.id)) {
    throw new Error(`invalid plugin ID ${JSON.stringify(raw.id)}`);
  }

  const permissions = Array.isArray(raw.permissions) ? raw.permissions : [];
  for (const p of permissions) {
    if (!ALLOWED_PERMISSIONS.has(p)) throw new Error(`unknown permission "${p}"`);
  }
  const events = Array.isArray(raw.events) ? raw.events : [];
  for (const ev of events) {
    if (!ALLOWED_EVENTS.has(ev)) throw new Error(`unknown event "${ev}"`);
  }

  if (exports.get("memory") !== "memory" || imports.some((i) => i.kind === "memory")) {
    throw new Error("plugin must export its own memory");
  }
  for (const fn of ["cliamp_alloc", "cliamp_handle"]) {
    if (exports.get(fn) !== "function") throw new Error(`missing ${fn} export`);
  }
  if (raw.visualizer && exports.get("cliamp_render") !== "function") {
    throw new Error("missing cliamp_render export");
  }

  let setup: WasmSetup | undefined;
  const setupSections = WebAssembly.Module.customSections(mod, "cliamp.setup");
  if (setupSections.length > 1 || (setupSections[0]?.byteLength ?? 0) > MAX_MANIFEST_BYTES) {
    throw new Error("duplicate or oversized cliamp.setup section");
  }
  if (setupSections.length === 1) {
    setup = JSON.parse(decoder.decode(setupSections[0])) as WasmSetup;
  }

  return {
    abi: CLIAMP_WASM_ABI,
    id: raw.id,
    name: raw.name?.trim() || raw.id,
    version: raw.version,
    description: raw.description,
    permissions,
    events,
    commands: Array.isArray(raw.commands) ? raw.commands : [],
    keys: raw.keys,
    visualizer: raw.visualizer === true,
    bands: raw.bands,
    provider: raw.provider,
    fields: Array.isArray(raw.fields) ? raw.fields : [],
    extensions: raw.extensions,
    setup,
  };
}
