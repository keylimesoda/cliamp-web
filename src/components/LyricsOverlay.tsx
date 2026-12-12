import { useEffect, useRef, useState } from "react";
import { activeLineIndex, fetchLyrics, type LyricsResult } from "../core/lyrics";
import { usePlayerStore } from "../store/player";

const OFFSET_KEY = "cliamp-web:lyrics-offset-ms";
const OFFSET_LIMIT_MS = 10_000;

function readOffsetMs(): number {
  try {
    const raw = Number(localStorage.getItem(OFFSET_KEY) ?? "0");
    return Number.isFinite(raw) ? Math.max(-OFFSET_LIMIT_MS, Math.min(OFFSET_LIMIT_MS, raw)) : 0;
  } catch {
    return 0;
  }
}

/**
 * Lyrics overlay — toggled from Now Playing. Synced tracks auto-scroll ONLY
 * when the active line index changes, support ±10s drift offset, and expose
 * explicit Retry on lookup errors.
 */
export default function LyricsOverlay({ onClose }: { onClose: () => void }) {
  const track = usePlayerStore((s) => s.track);
  const position = usePlayerStore((s) => s.position);
  const streamTitleOverride = usePlayerStore((s) => s.streamTitleOverride);
  const [lyrics, setLyrics] = useState<LyricsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [offsetMs, setOffsetMs] = useState(readOffsetMs);
  const listRef = useRef<HTMLDivElement>(null);

  const live = track?.stream === true || track?.live === true;
  const local = track?.provider === "local";
  const streamTitle = track?.streamTitle?.trim() || streamTitleOverride?.trim() || "";
  // For live streams, only look up lyrics from an actual stream title, never the station name.
  const lyricsTitle = live ? streamTitle : track?.title;
  const lyricsArtist = live && streamTitle ? undefined : track?.artist;
  const synced = !live && lyrics?.synced === true;

  const adjustOffset = (deltaMs: number) => {
    setOffsetMs((prev) => {
      const next = Math.max(-OFFSET_LIMIT_MS, Math.min(OFFSET_LIMIT_MS, prev + deltaMs));
      try { localStorage.setItem(OFFSET_KEY, String(next)); } catch { /* ignore */ }
      return next;
    });
  };

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    setLyrics(null);
    fetchLyrics(lyricsArtist, lyricsTitle, { live: false, local, signal: ac.signal })
      .then((r) => {
        if (!ac.signal.aborted) setLyrics(r);
      })
      .catch((e) => {
        if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "lookup failed");
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [track?.path, lyricsArtist, lyricsTitle, local, attempt]);

  const effectivePos = position + offsetMs / 1000;
  const activeIdx = synced && lyrics ? activeLineIndex(lyrics.lines, effectivePos) : -1;

  // Auto-scroll only when activeIdx actually changes so manual scrolling works.
  useEffect(() => {
    if (!synced || activeIdx === -1 || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-line="${activeIdx}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [synced, activeIdx]);

  return (
    <div className="lyrics-overlay" role="dialog" aria-label="Lyrics">
      <div className="lyrics-header">
        <span className="screen-label">
          {synced ? "Synced" : live ? "Live" : "Lyrics"}
          {lyrics?.source === "lrclib" ? " · LRCLIB" : ""}
        </span>
        <div className="row-actions">
          {synced ? (
            <>
              <button type="button" onClick={() => adjustOffset(-500)} aria-label="Lyrics earlier 0.5s">−0.5s</button>
              <span className="dim">{offsetMs === 0 ? "0.0s" : `${offsetMs > 0 ? "+" : ""}${(offsetMs / 1000).toFixed(1)}s`}</span>
              <button type="button" onClick={() => adjustOffset(500)} aria-label="Lyrics later 0.5s">+0.5s</button>
            </>
          ) : null}
          <button type="button" className="btn-accent" onClick={onClose} aria-label="Close lyrics">
            ✕
          </button>
        </div>
      </div>
      <div className="lyrics-body" ref={listRef}>
        {loading ? <p className="dim">looking up…</p> : null}
        {error ? (
          <div className="recovery-controls">
            <p className="dim" role="alert">ERR: {error}</p>
            <button type="button" onClick={() => setAttempt((a) => a + 1)}>Retry</button>
          </div>
        ) : null}
        {!loading && !error && lyrics && lyrics.lines.length === 0 ? (
          <p className="dim">no lyrics found</p>
        ) : null}
        {!loading && !error && lyrics && lyrics.lines.length > 0
          ? lyrics.lines.map((l, i) => (
              <div
                key={i}
                data-line={i}
                className={
                  "lyrics-line" +
                  (i === activeIdx ? " is-active" : "") +
                  (synced && activeIdx !== -1 && i < activeIdx ? " is-past" : "")
                }
              >
                {l.text || "\u00a0"}
              </div>
            ))
          : null}
      </div>
    </div>
  );
}
