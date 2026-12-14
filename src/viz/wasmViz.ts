/**
 * Canvas renderer for upstream cliamp ABI 1 Wasm visualizers (e.g. Rust Prism
 * `spectrum.wasm`) and Music ABI 1 visualizers returning 0xff binary cell frames.
 */
import type { BinaryCellFrame, WasmVisualFrame } from "../wasm/instance";
import type { VizColors } from "./types";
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

function buildAnsi16(colors?: VizColors): { normal: string[]; bright: string[] } {
  const red = colors?.spectrumHigh || colors?.red || "#f87171";
  const green = colors?.spectrumLow || "#4ade80";
  const yellow = colors?.spectrumMid || "#facc15";
  const cyan = colors?.accent || "#38bdf8";
  const white = colors?.white || "#f8fafc";
  const dim = colors?.dim || "#64748b";
  // Normal (30-37) are dimmed/unlit variants; bright (90-97) are lit LED variants.
  return {
    normal: [
      "#1e293b", // 30 black
      "#7f2a2a", // 31 red (dim)
      "#255e36", // 32 green (dim)
      "#6e5b1e", // 33 yellow (dim)
      "#274472", // 34 blue (dim)
      "#6b2b6b", // 35 magenta (dim)
      "#1e5e68", // 36 cyan (dim)
      dim,       // 37 white (dim)
    ],
    bright: [
      "#64748b", // 90 bright black
      red,       // 91 bright red
      green,     // 92 bright green
      yellow,    // 93 bright yellow
      "#60a5fa", // 94 bright blue
      "#e879f9", // 95 bright magenta
      cyan,      // 96 bright cyan
      white,     // 97 bright white
    ],
  };
}

function drawAnsiTextFrame(
  ctx: CanvasRenderingContext2D,
  text: string,
  rows: number,
  cols: number,
  cellW: number,
  cellH: number,
  defaultFg: string,
  colors?: VizColors,
): void {
  const ansi = buildAnsi16(colors);
  const lines = text.split("\n");
  let fg = defaultFg;
  let bg: string | null = null;
  let lastFg = "";

  for (let r = 0; r < Math.min(lines.length, rows); r++) {
    const line = lines[r];
    const y = r * cellH;
    const cy = y + cellH * 0.5;
    let col = 0;
    let i = 0;

    while (i < line.length && col < cols) {
      if (line.charCodeAt(i) === 0x1b && line.charCodeAt(i + 1) === 0x5b) {
        const end = line.indexOf("m", i + 2);
        if (end !== -1) {
          const seq = line.slice(i + 2, end);
          const codes = seq ? seq.split(";").map(Number) : [0];
          for (let k = 0; k < codes.length; k++) {
            const code = codes[k];
            if (code === 0) {
              fg = defaultFg;
              bg = null;
            } else if (code >= 30 && code <= 37) {
              fg = ansi.normal[code - 30];
            } else if (code >= 90 && code <= 97) {
              fg = ansi.bright[code - 90];
            } else if (code === 39) {
              fg = defaultFg;
            } else if (code >= 40 && code <= 47) {
              bg = ansi.normal[code - 40];
            } else if (code >= 100 && code <= 107) {
              bg = ansi.bright[code - 100];
            } else if (code === 49) {
              bg = null;
            } else if ((code === 38 || code === 48) && codes[k + 1] === 5 && k + 2 < codes.length) {
              const c256 = XTERM_256[codes[k + 2]] ?? defaultFg;
              if (code === 38) fg = c256; else bg = c256;
              k += 2;
            } else if ((code === 38 || code === 48) && codes[k + 1] === 2 && k + 4 < codes.length) {
              const rgb = `rgb(${codes[k + 2]},${codes[k + 3]},${codes[k + 4]})`;
              if (code === 38) fg = rgb; else bg = rgb;
              k += 4;
            }
          }
          i = end + 1;
          continue;
        }
      }

      const cp = line.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      if (bg) {
        ctx.fillStyle = bg;
        ctx.fillRect(col * cellW, y, Math.ceil(cellW), Math.ceil(cellH));
        lastFg = "";
      }
      if (cp !== 0x20 && cp !== 0x0d) {
        if (fg !== lastFg) {
          ctx.fillStyle = fg;
          lastFg = fg;
        }
        ctx.fillText(String.fromCodePoint(cp), (col + 0.5) * cellW, cy);
      }
      col++;
      i += step;
    }
  }
}

export function drawWasmVisualFrame(
  ctx: CanvasRenderingContext2D,
  frame: WasmVisualFrame,
  w: number,
  h: number,
  bgColor: string,
  fgColor: string,
  colors?: VizColors,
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
    drawAnsiTextFrame(ctx, frame.text, frame.rows, frame.cols, cellW, cellH, fgColor, colors);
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
