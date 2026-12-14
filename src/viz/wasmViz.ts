/**
 * Canvas renderer for upstream cliamp ABI 1 Wasm visualizers (e.g. Rust Prism
 * `spectrum.wasm`) and Music ABI 1 visualizers returning 0xff binary cell frames.
 */
import type { BinaryCellFrame, WasmVisualFrame } from "../wasm/instance";
import { wasmHost } from "../wasm/host";

/** Standard xterm 256-color palette lookup table. */
const XTERM_256: string[] = (() => {
  const base16 = [
    "#000000", "#800000", "#008000", "#808000", "#000080", "#800080", "#008080", "#c0c0c0",
    "#808080", "#ff0000", "#00ff00", "#ffff00", "#0000ff", "#ff00ff", "#00ffff", "#ffffff",
  ];
  const out = [...base16];
  const steps = [0, 95, 135, 175, 215, 255];
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        out.push(`rgb(${steps[r]},${steps[g]},${steps[b]})`);
      }
    }
  }
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    out.push(`rgb(${v},${v},${v})`);
  }
  return out;
})();

export function drawWasmVisualFrame(
  ctx: CanvasRenderingContext2D,
  frame: WasmVisualFrame,
  w: number,
  h: number,
  bgColor: string,
  fgColor: string,
): void {
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, w, h);

  const cellH = h / Math.max(1, frame.rows);
  const cellW = w / Math.max(1, frame.cols);
  const fontSize = Math.max(8, Math.floor(Math.min(cellH * 0.92, cellW / 0.6)));
  ctx.font = `${fontSize}px "CLIAMP FreeMono", "CLIAMP JetBrains Mono", monospace`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";

  if (frame.kind === "text") {
    ctx.fillStyle = fgColor;
    const lines = frame.text.split("\n");
    for (let r = 0; r < Math.min(lines.length, frame.rows); r++) {
      const clean = lines[r].replace(/\x1b\[[0-9;]*m/g, "");
      const y = (r + 0.5) * cellH;
      for (let c = 0; c < Math.min(clean.length, frame.cols); c++) {
        const ch = clean[c];
        if (ch !== " ") ctx.fillText(ch, (c + 0.5) * cellW, y);
      }
    }
    return;
  }

  drawBinaryCells(ctx, frame, cellW, cellH);
}

function drawBinaryCells(
  ctx: CanvasRenderingContext2D,
  frame: BinaryCellFrame,
  cellW: number,
  cellH: number,
): void {
  const { rows, cols, runes, fg, bg } = frame;
  let lastBg = -1;
  let lastFg = -1;
  for (let r = 0; r < rows; r++) {
    const y = r * cellH;
    const cy = y + cellH * 0.5;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const bgIdx = bg[idx];
      if (bgIdx !== 0) {
        if (bgIdx !== lastBg) {
          ctx.fillStyle = XTERM_256[bgIdx] ?? "#000000";
          lastBg = bgIdx;
        }
        ctx.fillRect(c * cellW, y, Math.ceil(cellW), Math.ceil(cellH));
      }
      const ch = runes[idx];
      if (ch !== 0x20 && ch !== 0) {
        const fgIdx = fg[idx];
        if (fgIdx !== lastFg || bgIdx !== 0) {
          ctx.fillStyle = XTERM_256[fgIdx] ?? "#ffffff";
          lastFg = fgIdx;
        }
        ctx.fillText(String.fromCodePoint(ch), (c + 0.5) * cellW, cy);
      }
    }
  }
}

function resampleBands(src: Float32Array, target: number): Float32Array {
  if (target <= 0 || src.length === target || src.length === 0) return new Float32Array(src);
  const out = new Float32Array(target);
  if (src.length === 1) {
    out.fill(src[0]);
    return out;
  }
  const scale = (src.length - 1) / Math.max(1, target - 1);
  for (let i = 0; i < target; i++) {
    const pos = i * scale;
    const lo = Math.floor(pos);
    const hi = Math.min(src.length - 1, lo + 1);
    const t = pos - lo;
    out[i] = src[lo] * (1 - t) + src[hi] * t;
  }
  return out;
}

/** Async double-buffered controller for a Wasm visualizer plugin inside Visualizer.tsx. */
export class WasmVizSession {
  readonly pluginId: string;
  private frameNum = 0;
  private inFlight = false;
  private latest: WasmVisualFrame | null = null;
  private initSize = "";

  constructor(pluginId: string) {
    this.pluginId = pluginId;
  }

  requestFrame(rows: number, cols: number, bands: Float32Array): WasmVisualFrame | null {
    const sizeKey = `${rows}x${cols}`;
    if (!this.inFlight) {
      this.inFlight = true;
      const num = ++this.frameNum;
      const targetBands = wasmHost.getInfo(this.pluginId)?.manifest.bands ?? 0;
      const copy = resampleBands(bands, targetBands);
      const needsInit = this.initSize !== sizeKey;
      this.initSize = sizeKey;
      void (async () => {
        try {
          if (needsInit) {
            await wasmHost.invoke(this.pluginId, "vis.init", { rows, cols }, 2000);
          }
          const f = await wasmHost.renderVisualizer(this.pluginId, rows, cols, num, copy);
          if (f) this.latest = f;
        } catch {
          // Non-fatal: retain previous frame.
        } finally {
          this.inFlight = false;
        }
      })();
    }
    return this.latest;
  }

  destroy(): void {
    this.latest = null;
    void wasmHost.invoke(this.pluginId, "vis.destroy", null, 1000).catch(() => {});
  }
}
