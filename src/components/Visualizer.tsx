import { useEffect, useRef, useState } from "react";
import { getEngine, usePlayerStore } from "../store/player";
import { useVizStore } from "../store/viz";
import { VISUALIZERS } from "../viz/registry";
import { drawFrame } from "../viz/draw";
import { drawWasmVisualFrame, WasmVizSession } from "../viz/wasmViz";
import { VIZ_COLS, VIZ_ROWS } from "../viz/types";
import type { VizColors, VizData, Visualizer as Viz } from "../viz/types";

// Original cadence (ui/tick.go): ~60 FPS while playing, 5 FPS when idle.
const TICK_PLAYING_MS = 16;
const TICK_PAUSED_MS = 200;
const WAVE_ZERO = new Float32Array(1024);
const CELL_ASPECT = 0.62;

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function readColors(): VizColors {
  return {
    accent: cssVar("--accent", "#7ec97e"),
    text: cssVar("--text", "#d8e8d8"),
    dim: cssVar("--text-dim", "#6a7a6a"),
    spectrumLow: cssVar("--spectrum-low", "#7ec97e"),
    spectrumMid: cssVar("--spectrum-mid", "#d8c97e"),
    spectrumHigh: cssVar("--spectrum-high", "#d87e7e"),
    red: cssVar("--error", "#d87e7e"),
    white: cssVar("--fg-bright", "#f0f0e8"),
    bg: cssVar("--bg-sunken", "#0a0e0a"),
  };
}

export function immersiveRowsForRect(width: number, height: number): number {
  if (width <= 0 || height <= 0) return VIZ_ROWS;
  return Math.max(8, Math.min(64, Math.round((height * VIZ_COLS * CELL_ASPECT) / width)));
}

function vizData(cols: number, rows: number, colors: VizColors): VizData {
  const st = usePlayerStore.getState();
  const eng = getEngine();
  return {
    bands: eng ? eng.getBands() : new Float32Array(10),
    waveform: eng?.getWaveform() ?? WAVE_ZERO,
    stereoLevels: eng?.getStereoLevels(),
    t: performance.now() / 1000,
    dt: 0,
    playing: st.state === "playing",
    cols,
    rows,
    colors,
  };
}

interface VisualizerProps {
  immersive?: boolean;
  onOpenFull?: () => void;
}

/**
 * Visualizer — all built-in cliamp modes plus upstream Wasm visualizers (Prism).
 * Sizes the canvas backing store to real CSS dimensions × DPR, caches theme
 * colors per theme change, and halts rAF completely in None mode.
 */
export default function Visualizer({ immersive = false, onOpenFull }: VisualizerProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [grid, setGrid] = useState({ cols: VIZ_COLS, rows: VIZ_ROWS });
  const index = useVizStore((s) => s.index);
  const theme = usePlayerStore((s) => s.theme);
  const entry = VISUALIZERS[index];
  const name = entry?.name ?? "";

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;

      const rows = immersive ? immersiveRowsForRect(rect.width, rect.height) : VIZ_ROWS;
      setGrid((g) => (g.cols === VIZ_COLS && g.rows === rows ? g : { cols: VIZ_COLS, rows }));
    };

    if (typeof ResizeObserver === "undefined") {
      canvas.width = 900;
      canvas.height = 200;
      return;
    }
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    return () => observer.disconnect();
  }, [immersive]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !entry) return;
    const ctx = canvas.getContext("2d");
    ctx?.clearRect(0, 0, canvas.width, canvas.height);

    // Halt rAF loop completely in None mode.
    if (entry.name === "None") return;

    if ("fonts" in document) {
      void document.fonts.load('12px "CLIAMP FreeMono"', "⣿█").catch(() => {});
    }

    const cachedColors = readColors();
    const wasmSession = entry.wasmPluginId ? new WasmVizSession(entry.wasmPluginId) : null;
    const viz: Viz | null = wasmSession ? null : entry.make();
    viz?.init?.(grid.cols, grid.rows);

    let raf = 0;
    let last = performance.now();

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const interval = usePlayerStore.getState().state === "playing" ? TICK_PLAYING_MS : TICK_PAUSED_MS;
      const dt = now - last;
      if (dt < interval) return;
      last = now - (dt % interval);

      const d = vizData(grid.cols, grid.rows, cachedColors);
      d.dt = dt / 1000;
      try {
        if (wasmSession && ctx) {
          const wf = wasmSession.requestFrame(grid.rows, grid.cols, d.bands);
          if (wf) drawWasmVisualFrame(ctx, wf, canvas.width, canvas.height, cachedColors.bg, cachedColors.text, cachedColors);
        } else if (viz) {
          viz.tick(dt / 1000, d);
          drawFrame(canvas, viz.render(d), d, cachedColors.text);
        }
      } catch {
        // A broken frame must never take down the player.
      }
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      wasmSession?.destroy();
    };
  }, [grid.cols, grid.rows, index, theme, entry]);

  return (
    <div className="viz-wrap">
      <canvas
        ref={ref}
        className={"visualizer" + (immersive ? " is-immersive" : "") + (name === "None" ? " is-none" : "")}
        role="button"
        tabIndex={0}
        aria-label={`Visualizer: ${name}. Tap to switch.`}
        onClick={() => useVizStore.getState().cycle()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); useVizStore.getState().cycle(); }
        }}
      />
      {onOpenFull && <button className="viz-full-toggle" onClick={onOpenFull} aria-label="Open full visualizer">
        <span className="viz-full-glyph" aria-hidden>V</span>
      </button>}
    </div>
  );
}
