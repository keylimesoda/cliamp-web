import { afterEach, describe, expect, it, vi } from "vitest";
import { activeLineIndex, fetchLyrics, parseLRC } from "./lyrics";

describe("LRC v2.4 fixes", () => {
  it("expands repeated cues, orders them, and parses hundredths and milliseconds", () => {
    const result = parseLRC("\uFEFF[ar:Artist]\n[00:45.123][00:12.34]Chorus\n[00:02]Verse\nNotes");
    expect(result).toEqual({ synced: true, lines: [
      { time: 2, text: "Verse" }, { time: 12.34, text: "Chorus" }, { time: 45.123, text: "Chorus" },
    ] });
    expect(activeLineIndex(result.lines, 45.12)).toBe(1);
    expect(activeLineIndex(result.lines, 45.124)).toBe(2);
  });
  it("accepts long recordings and single fractional digits", () => {
    expect(parseLRC("[123:45.6]Long").lines).toEqual([{ time: 7425.6, text: "Long" }]);
  });
  it("keeps plain lyrics unsynced", () => {
    expect(parseLRC("Verse\nChorus")).toEqual({ synced: false, lines: [{ time: -1, text: "Verse" }, { time: -1, text: "Chorus" }] });
  });
});

describe("remote lyrics query normalization", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function requestedQuery(artist: string | undefined, title: string, options?: { live?: boolean; local?: boolean }): Promise<string> {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    vi.stubGlobal("fetch", fetcher);
    await fetchLyrics(artist, title, options);
    const request = fetcher.mock.calls[0]?.[0];
    if (typeof request !== "string") throw new Error("LRCLIB request was not made");
    return new URL(request).searchParams.get("q") ?? "";
  }

  it("splits a remote title into artist and song when artist metadata is absent", async () => {
    expect(await requestedQuery(undefined, "Artist - Song Name")).toBe("Artist Song Name");
  });

  it("preserves a live station title rather than treating it as an artist and song", async () => {
    expect(await requestedQuery(undefined, "Station - Live Mix", { live: true })).toBe("Station - Live Mix");
  });

  it("preserves local filenames that happen to contain an artist-song separator", async () => {
    expect(await requestedQuery(undefined, "Artist - Song Name", { local: true })).toBe("Artist - Song Name");
  });

  it("does not override an explicit artist field", async () => {
    expect(await requestedQuery("Provided Artist", "Song - Subtitle")).toBe("Provided Artist Song - Subtitle");
  });
});
