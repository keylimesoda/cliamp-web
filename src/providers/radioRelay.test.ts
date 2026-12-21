import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRelayConfig, writeRelayConfig } from "../core/relay";
import { resolveArtworkUrl } from "../core/artwork";
import * as rssModule from "../core/rss";
import type { Track } from "../core/types";
import {
  filterHttpsReachableStations,
  resetRadioHttpsStateForTests,
  setStaticRadioHttpsMapForTests,
} from "./radioHttps";
import { radioProvider } from "./radio";
import { podcastBrowse, podcastProvider } from "./podcast";

describe("cliamphelp relay integration", () => {
  afterEach(() => {
    clearRelayConfig();
    resetRadioHttpsStateForTests();
    vi.restoreAllMocks();
  });

  it("keeps bare-IP, bad-HTTPS, and ssl_error stations when relay is active while still preferring direct HTTPS", async () => {
    writeRelayConfig({ url: "https://cliamphelp.electriclab.net", token: "tok", enabled: true });
    setStaticRadioHttpsMapForTests({
      version: 1,
      ok: ["good.radio.example"],
      p443: ["custom.radio.example:8000"],
      bad: ["http-only.radio.example:8000"],
    });

    const tracks: Track[] = [
      { path: "http://good.radio.example/live.mp3", title: "Good", stream: true, live: true, provider: "radio" },
      { path: "http://custom.radio.example:8000/live.mp3", title: "Port443", stream: true, live: true, provider: "radio" },
      { path: "http://http-only.radio.example:8000/;", title: "HttpOnly", stream: true, live: true, provider: "radio" },
      { path: "http://198.58.98.83:8040/stream", title: "BareIP", stream: true, live: true, provider: "radio" },
      { path: "https://expired.radio.example/live", title: "ExpiredTLS", stream: true, live: true, provider: "radio", providerMeta: { sslError: 1 } },
    ];

    const kept = await filterHttpsReachableStations(tracks);
    expect(kept.map((t) => t.title)).toEqual(["Good", "Port443", "HttpOnly", "BareIP", "ExpiredTLS"]);

    // Direct HTTPS upgrades stay direct
    expect((await radioProvider.resolveSource(kept[0])).url).toBe("https://good.radio.example/live.mp3");
    expect((await radioProvider.resolveSource(kept[1])).url).toBe("https://custom.radio.example/live.mp3");

    // HTTP-only and bare-IP route through relay
    expect((await radioProvider.resolveSource(kept[2])).url).toBe(
      "https://cliamphelp.electriclab.net/stream?t=tok&u=http%3A%2F%2Fhttp-only.radio.example%3A8000%2F%3B",
    );
    expect((await radioProvider.resolveSource(kept[3])).url).toBe(
      "https://cliamphelp.electriclab.net/stream?t=tok&u=http%3A%2F%2F198.58.98.83%3A8040%2Fstream",
    );

    // ssl_error routes through relay with insecure=1
    expect((await radioProvider.resolveSource(kept[4])).url).toBe(
      "https://cliamphelp.electriclab.net/stream?t=tok&u=https%3A%2F%2Fexpired.radio.example%2Flive&insecure=1",
    );
  });

  it("relays HTTP podcast audio and falls back to relay for CORS-blocked RSS feeds", async () => {
    writeRelayConfig({ url: "https://cliamphelp.electriclab.net", token: "tok", enabled: true });

    const ep: Track = {
      path: "http://media.example.com/ep1.mp3",
      title: "Episode 1",
      provider: "podcast",
    };
    const resolved = await podcastProvider.resolveSource(ep);
    expect(resolved.url).toBe(
      "https://cliamphelp.electriclab.net/stream?t=tok&u=http%3A%2F%2Fmedia.example.com%2Fep1.mp3",
    );

    const rss = `<?xml version="1.0"?><rss><channel><title>Test Show</title><item><title>Ep 1</title><enclosure url="https://cdn.example.com/1.mp3" type="audio/mpeg"/></item></channel></rss>`;
    vi.spyOn(rssModule, "parseFeed").mockReturnValueOnce({
      title: "Test Show",
      episodes: [{ path: "https://cdn.example.com/1.mp3", title: "Ep 1", provider: "podcast" }],
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response(rss, { status: 200, headers: { "Content-Type": "application/rss+xml" } }));

    const episodes = await podcastBrowse.showEpisodes("https://nocors.example.com/feed.xml", "Test Show");
    expect(episodes).toHaveLength(1);
    expect(episodes[0].title).toBe("Ep 1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      "https://cliamphelp.electriclab.net/fetch?t=tok&u=https%3A%2F%2Fnocors.example.com%2Ffeed.xml",
    );
  });

  it("wraps HTTP artwork URLs on demand without affecting HTTPS URLs", () => {
    writeRelayConfig({ url: "https://cliamphelp.electriclab.net", token: "tok", enabled: true });
    expect(resolveArtworkUrl("http://station.example.com/logo.png")).toBe(
      "https://cliamphelp.electriclab.net/fetch?t=tok&u=http%3A%2F%2Fstation.example.com%2Flogo.png",
    );
    expect(resolveArtworkUrl("https://station.example.com/logo.png")).toBe(
      "https://station.example.com/logo.png",
    );
  });
});
