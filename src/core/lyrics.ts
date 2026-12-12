/**
 * Lyrics — LRC parsing + LRCLIB lookup.
 * Synced mode (timestamped lines + known position) auto-scrolls and highlights
 * the active line; scroll mode (plain lyrics or live streams) shows static text.
 */

export interface LyricLine {
  time: number; // seconds; -1 for plain (untimestamped) lines
  text: string;
}
export interface LyricsResult {
  synced: boolean;
  lines: LyricLine[];
  source: "lrclib" | "none";
}

// Anchored leading LRC timestamp: [mm:ss], [mm:ss.xx], or [mm:ss.xxx].
const LEADING_TS = /^\[(\d+):([0-5]\d)(?:\.(\d{1,3}))?\]/;
// Strict LRC ID tag: [ar:...], [ti:...], [al:...], [offset:...], [#...]
const LRC_ID_TAG = /^\[[A-Za-z#]+:[^\]]*\]$/;
// Query noise suffixes stripped to match upstream lyrics/lyrics.go cleanQuery.
const NOISE_RE = /\s*(?:[\[(](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyrics?|audio|hd|hq|4k|remastered(?:\s*\d{4})?|explicit|clean|feat\.?[^)\]]*)[\])]|-\s*official\s*(?:music\s*)?(?:video|audio|lyric\s*video))\s*/gi;

/** Parse LRC text into lines. Returns {synced, lines}. Plain text -> synced=false. */
export function parseLRC(text: string): { synced: boolean; lines: LyricLine[] } {
  const out: LyricLine[] = [];
  let synced = false;
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      out.push({ time: -1, text: "" });
      continue;
    }
    // Collect ONLY leading timestamps so inline [mm:ss] in lyric text isn't misparsed.
    const times: number[] = [];
    let rest = trimmed;
    while (true) {
      const m = LEADING_TS.exec(rest);
      if (!m) break;
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const fracRaw = m[3] ?? "0";
      const frac = Number(`0.${fracRaw}`);
      times.push(min * 60 + sec + frac);
      rest = rest.slice(m[0].length).trimStart();
    }
    if (times.length > 0) {
      synced = true;
      const lyricText = rest.trim();
      for (const time of times) {
        out.push({ time, text: lyricText });
      }
    } else {
      if (LRC_ID_TAG.test(trimmed)) continue;
      out.push({ time: -1, text: trimmed });
    }
  }
  if (synced) {
    for (let i = out.length - 1; i >= 0; i--) if (out[i].time < 0) out.splice(i, 1);
    out.sort((a, b) => a.time - b.time);
  } else {
    // Trim leading/trailing blank stanza lines while preserving internal stanza breaks.
    while (out.length > 0 && out[0].text === "") out.shift();
    while (out.length > 0 && out[out.length - 1].text === "") out.pop();
  }
  return { synced, lines: out };
}

export function cleanLyricsQuery(s: string): string {
  return s.replace(NOISE_RE, " ").replace(/\s+/g, " ").trim();
}

export interface LyricsLookupOptions {
  /** Live station names are not reliably formatted as "Artist - Song". */
  live?: boolean;
  /** Local paths are filenames, not provider-supplied track metadata. */
  local?: boolean;
  signal?: AbortSignal;
}

function buildQuery(artist?: string, title?: string, options: LyricsLookupOptions = {}): string {
  const a = cleanLyricsQuery(artist ?? "");
  const t = cleanLyricsQuery(title ?? "");
  if (a) return t ? `${a} ${t}` : a;
  if (t && !options.live && !options.local) {
    const separator = t.indexOf(" - ");
    if (separator > 0) {
      const inferredArtist = t.slice(0, separator).trim();
      const song = t.slice(separator + 3).trim();
      if (inferredArtist && song) return `${inferredArtist} ${song}`;
    }
  }
  return t;
}

/**
 * Look up lyrics on LRCLIB.
 * Returns `source: "none"` when no lyrics match, and throws on network/HTTP
 * errors so the UI can distinguish lookup failures from not-found.
 */
export async function fetchLyrics(
  artist: string | undefined,
  title: string | undefined,
  options: LyricsLookupOptions = {},
): Promise<LyricsResult> {
  const q = buildQuery(artist, title, options);
  if (!q) return { synced: false, lines: [], source: "none" };
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
  interface LrcResult {
    plainLyrics?: string;
    syncedLyrics?: string;
    instrumental?: boolean;
  }
  const res = await fetch(url, options.signal ? { signal: options.signal } : undefined);
  if (!res.ok) throw new Error(`LRCLIB HTTP ${res.status}`);
  const data = (await res.json()) as LrcResult[];
  if (!Array.isArray(data) || data.length === 0) return { synced: false, lines: [], source: "none" };
  // prefer the first result with timestamped (synced) lyrics
  for (const r of data) {
    if (r.instrumental) continue;
    const lrc = parseLRC(r.syncedLyrics ?? "");
    if (lrc.synced && lrc.lines.length > 0) return { synced: true, lines: lrc.lines, source: "lrclib" };
  }
  // otherwise the first result with plain lyrics
  for (const r of data) {
    if (r.instrumental) continue;
    const lrc = parseLRC(r.plainLyrics ?? "");
    if (lrc.lines.length > 0) return { synced: false, lines: lrc.lines, source: "lrclib" };
  }
  return { synced: false, lines: [], source: "none" };
}

/** Index of the active line for a given position in synced mode. */
export function activeLineIndex(lines: LyricLine[], position: number): number {
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time >= 0 && lines[i].time <= position) idx = i;
    else if (lines[i].time > position) break;
  }
  return idx;
}
