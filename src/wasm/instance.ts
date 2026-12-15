/**
 * cliamp Wasm ABI 1 guest instance runner.
 *
 * Works identically inside a browser Web Worker AND in Node/Vitest tests.
 * Enforces upstream's exact ABI 1 framing, init-time host lockout, 8 MiB
 * message limits, permission checks, and binary 0xff visualizer cell decoding.
 */
import { MAX_MESSAGE_BYTES, readWasmManifest, type WasmManifest } from "./manifest";
import { createWasiImports } from "./wasi";

export type HostCallHandler = (method: string, params: Record<string, unknown>) => unknown;

export interface BinaryCellFrame {
  kind: "cells";
  rows: number;
  cols: number;
  /** Interleaved per cell: rune (u32), fg256 (u8), bg256 (u8). */
  runes: Uint32Array;
  fg: Uint8Array;
  bg: Uint8Array;
}

export interface TextVisualFrame {
  kind: "text";
  rows: number;
  cols: number;
  text: string;
}

export type WasmVisualFrame = BinaryCellFrame | TextVisualFrame;

interface CliampExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  cliamp_alloc?: (size: number) => number;
  cliamp_handle?: (size: number) => bigint;
  cliamp_render?: (size: number) => bigint;
  // Music ABI 1 exports
  music_vis_abi?: () => number;
  music_vis_info?: () => bigint;
  music_vis_input?: () => number;
  music_vis_resize?: (cols: number, rows: number) => number;
  music_vis_frame?: () => void;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8");

const PERMISSION_GROUPS = new Set([
  "fs", "exec", "credentials", "notify", "http", "websocket", "telegram", "browser", "keymap",
]);

const READONLY_STATE_METHODS = new Set([
  "player.get", "player.state", "player.status", "player.position", "player.duration",
  "player.volume", "player.speed", "player.mono", "player.repeat",
  "player.repeat_mode", "player.shuffle", "player.eq_preset", "player.eq_bands",
  "player.stream_title",
  "track.get", "track.current", "track.title", "track.artist", "track.album", "track.genre",
  "track.path", "track.duration", "track.album_art_url",
  "queue.list", "queue.count", "queue.get",
]);

export class WasmPluginInstance {
  readonly manifest: WasmManifest;
  private exports!: CliampExports;
  private host: HostCallHandler | null = null;
  private replyBuf: Uint8Array | null = null;
  private closed = false;
  private permSet: Set<string>;
  private onLog?: (stream: "stdout" | "stderr", text: string) => void;

  private constructor(manifest: WasmManifest, onLog?: (stream: "stdout" | "stderr", text: string) => void) {
    this.manifest = manifest;
    this.permSet = new Set(manifest.permissions);
    this.onLog = onLog;
  }

  static async create(
    wasmBytes: ArrayBuffer | Uint8Array<ArrayBufferLike>,
    host: HostCallHandler,
    opts: { fallbackId?: string; onLog?: (stream: "stdout" | "stderr", text: string) => void } = {},
  ): Promise<WasmPluginInstance> {
    const src = wasmBytes instanceof Uint8Array
      ? new Uint8Array(wasmBytes.buffer as ArrayBuffer, wasmBytes.byteOffset, wasmBytes.byteLength)
      : wasmBytes;
    const mod = await WebAssembly.compile(src);
    const manifest = readWasmManifest(mod, opts.fallbackId);
    const inst = new WasmPluginInstance(manifest, opts.onLog);

    let memoryRef: WebAssembly.Memory | null = null;
    const imports: WebAssembly.Imports = {};

    if (!manifest.music) {
      imports.wasi_snapshot_preview1 = createWasiImports({
        getMemory: () => {
          if (!memoryRef) throw new Error("wasm memory not ready");
          return memoryRef;
        },
        onLog: opts.onLog,
      });
      imports.cliamp = {
        call: (ptr: number, size: number) => inst.handleHostCall(ptr >>> 0, size >>> 0),
        read: (ptr: number, size: number) => inst.handleHostRead(ptr >>> 0, size >>> 0),
      };
    }

    const wasmInst = await WebAssembly.instantiate(mod, imports);
    inst.exports = wasmInst.exports as unknown as CliampExports;
    memoryRef = inst.exports.memory;

    // Host stays null during _initialize so top-level code cannot bypass permissions.
    inst.host = null;
    if (!manifest.music && typeof inst.exports._initialize === "function") {
      inst.exports._initialize();
    }
    if (manifest.music && inst.exports.music_vis_abi?.() !== 1) {
      throw new Error("unsupported Music visualizer ABI");
    }
    inst.host = host;
    return inst;
  }

  close(): void {
    this.closed = true;
    this.host = null;
    this.replyBuf = null;
  }

  private checkPermission(method: string): string | null {
    const dot = method.indexOf(".");
    const group = dot === -1 ? method : method.slice(0, dot);
    if (PERMISSION_GROUPS.has(group) && !this.permSet.has(group)) {
      return `${group} permission required`;
    }
    if ((group === "player" || group === "queue" || group === "track") && !READONLY_STATE_METHODS.has(method)) {
      if (!this.permSet.has("control")) return "control permission required";
    }
    if (group === "keymap" && !this.permSet.has("keymap")) return "keymap permission required";
    if (group === "browser" && !this.permSet.has("browser")) return "browser permission required";
    if (group === "catalog" && !this.permSet.has("catalog")) return "catalog permission required";
    if (group === "library" && !this.permSet.has("library")) return "library permission required";
    if (group === "ipc" && !this.permSet.has("control")) return "control permission required";
    return null;
  }

  private handleHostCall(ptr: number, size: number): number {
    this.replyBuf = null;
    if (this.closed || size > MAX_MESSAGE_BYTES) return 0;
    const mem = new Uint8Array(this.exports.memory.buffer);
    if (ptr + size > mem.byteLength) return 0;

    let reply: Record<string, unknown>;
    try {
      const req = JSON.parse(dec.decode(mem.subarray(ptr, ptr + size))) as {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (!this.host) {
        reply = { error: "host unavailable during initialization" };
      } else if (typeof req.method !== "string" || !req.method) {
        reply = { error: "missing host method" };
      } else {
        const permErr = this.checkPermission(req.method);
        if (permErr) {
          reply = { error: permErr };
        } else {
          const val = this.host(req.method, req.params ?? {});
          reply = { result: val === undefined ? true : val };
        }
      }
    } catch (e) {
      reply = { error: e instanceof Error ? e.message : String(e) };
    }

    let encoded = enc.encode(JSON.stringify(reply));
    if (encoded.byteLength > MAX_MESSAGE_BYTES) {
      encoded = enc.encode('{"error":"host response too large"}');
    }
    this.replyBuf = encoded;
    return encoded.byteLength;
  }

  private handleHostRead(ptr: number, size: number): number {
    if (!this.replyBuf || size !== this.replyBuf.byteLength) return 0;
    const mem = new Uint8Array(this.exports.memory.buffer);
    if (ptr + size > mem.byteLength) return 0;
    mem.set(this.replyBuf, ptr);
    this.replyBuf = null;
    return size;
  }

  private exchange(exportName: "cliamp_handle" | "cliamp_render", input: Uint8Array): Uint8Array {
    this.replyBuf = null;
    if (this.closed) throw new Error("plugin is closed");
    if (input.byteLength > MAX_MESSAGE_BYTES) throw new Error("request too large");
    const alloc = this.exports.cliamp_alloc;
    const fn = this.exports[exportName];
    if (!alloc || !fn) throw new Error(`missing ${exportName}`);

    const inPtr = alloc(input.byteLength) >>> 0;
    const memBefore = new Uint8Array(this.exports.memory.buffer);
    if (inPtr + input.byteLength > memBefore.byteLength) {
      throw new Error("invalid plugin input pointer");
    }
    memBefore.set(input, inPtr);

    const packed = fn(input.byteLength);
    const outPtr = Number((packed >> 32n) & 0xffffffffn);
    const outLen = Number(packed & 0xffffffffn);
    const memAfter = new Uint8Array(this.exports.memory.buffer);
    if (outLen > MAX_MESSAGE_BYTES || outPtr + outLen > memAfter.byteLength) {
      throw new Error("invalid plugin output range");
    }
    return memAfter.slice(outPtr, outPtr + outLen);
  }

  invoke<T = unknown>(method: string, params: unknown = {}): T {
    if (this.manifest.music) return null as T;
    const data = enc.encode(JSON.stringify({ method, params: params ?? {} }));
    const out = this.exchange("cliamp_handle", data);
    const reply = JSON.parse(dec.decode(out)) as { result?: T; error?: string };
    if (reply.error) throw new Error(reply.error);
    return (reply.result ?? null) as T;
  }

  render(rows: number, cols: number, frameNumber: number, bands: Float32Array | number[]): WasmVisualFrame | null {
    if (!this.manifest.visualizer) return null;
    if (this.manifest.music) return this.renderMusic(rows, cols, bands);
    const bandCount = this.manifest.bands || 10;
    const buf = new ArrayBuffer(16 + bandCount * 4);
    const view = new DataView(buf);
    view.setUint32(0, rows, true);
    view.setUint32(4, cols, true);
    view.setBigUint64(8, BigInt(frameNumber), true);
    const srcLen = bands.length || 1;
    for (let i = 0; i < bandCount; i++) {
      const srcIdx = Math.min(srcLen - 1, Math.floor((i * srcLen) / bandCount));
      view.setFloat32(16 + i * 4, bands[srcIdx] ?? 0, true);
    }

    const out = this.exchange("cliamp_render", new Uint8Array(buf));
    if (out.byteLength === 0) return null;

    // Mode 1: 0xff binary cell buffer (rows * cols * 6 bytes).
    if (out[0] === 0xff) {
      const expected = 1 + rows * cols * 6;
      if (out.byteLength < expected) return null;
      const cellCount = rows * cols;
      const runes = new Uint32Array(cellCount);
      const fg = new Uint8Array(cellCount);
      const bg = new Uint8Array(cellCount);
      const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      for (let i = 0; i < cellCount; i++) {
        const off = 1 + i * 6;
        const ch = dv.getUint32(off, true);
        runes[i] = ch < 0x20 || ch === 0x7f ? 0x20 : ch;
        fg[i] = out[off + 4];
        bg[i] = out[off + 5];
      }
      return { kind: "cells", rows, cols, runes, fg, bg };
    }

    // Mode 2: UTF-8 text/ANSI frame.
    return { kind: "text", rows, cols, text: dec.decode(out) };
  }

  private renderMusic(rows: number, cols: number, bands: Float32Array | number[]): BinaryCellFrame | null {
    const inputPtr = this.exports.music_vis_input?.() ?? 0;
    const cellsPtr = this.exports.music_vis_resize?.(cols, rows) ?? 0;
    if (!inputPtr || !cellsPtr) return null;
    const dv = new DataView(this.exports.memory.buffer);
    dv.setUint32(inputPtr + 0, 1448, true);
    dv.setUint32(inputPtr + 4, 1, true); // playing bit
    dv.setFloat32(inputPtr + 16, 1 / 60, true);
    dv.setUint32(inputPtr + 48, cols, true);
    dv.setUint32(inputPtr + 52, rows, true);
    dv.setUint32(inputPtr + 56, 64, true);
    const srcLen = bands.length || 1;
    for (let i = 0; i < 64; i++) {
      const v = bands[Math.min(srcLen - 1, Math.floor((i * srcLen) / 64))] ?? 0;
      dv.setFloat32(inputPtr + 168 + i * 4, v, true);
      dv.setFloat32(inputPtr + 424 + i * 4, v, true);
    }
    this.exports.music_vis_frame?.();
    const mem = new Uint8Array(this.exports.memory.buffer);
    const cellCount = rows * cols;
    const runes = new Uint32Array(cellCount);
    const fg = new Uint8Array(cellCount);
    const bg = new Uint8Array(cellCount);
    runes.fill(0x2588); // '█'
    for (let i = 0; i < cellCount; i++) {
      fg[i] = mem[cellsPtr + i] ?? 0;
      bg[i] = 0;
    }
    return { kind: "cells", rows, cols, runes, fg, bg };
  }

  log(stream: "stdout" | "stderr", text: string): void {
    this.onLog?.(stream, text);
  }
}
