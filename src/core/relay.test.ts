import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRelayFetchUrl,
  buildRelayMetaUrl,
  buildRelayStreamUrl,
  clearRelayConfig,
  getActiveRelay,
  isRelayActive,
  isRelayedUrl,
  normalizeRelayUrl,
  unwrapRelayUrl,
  withRelayIcyParam,
  writeRelayConfig,
} from "./relay";

describe("relay config and URL helpers", () => {
  afterEach(() => {
    clearRelayConfig();
  });

  it("normalizes valid URLs and rejects invalid or credentialed URLs", () => {
    expect(normalizeRelayUrl("https://cliamphelp.electriclab.net/")).toBe("https://cliamphelp.electriclab.net");
    expect(normalizeRelayUrl("  https://cliamphelp.electriclab.net/sub/// ")).toBe("https://cliamphelp.electriclab.net/sub");
    expect(normalizeRelayUrl("ftp://example.com")).toBeNull();
    expect(normalizeRelayUrl("https://user:pass@example.com")).toBeNull();
    expect(normalizeRelayUrl("not-a-url")).toBeNull();
  });

  it("returns original URLs unchanged when relay is unconfigured or disabled", () => {
    expect(isRelayActive()).toBe(false);
    expect(getActiveRelay()).toBeNull();
    expect(buildRelayStreamUrl("http://radio.example.com:8000/live")).toBe("http://radio.example.com:8000/live");
    expect(buildRelayFetchUrl("http://feeds.example.com/rss.xml")).toBe("http://feeds.example.com/rss.xml");

    writeRelayConfig({ url: "https://cliamphelp.electriclab.net", token: "abc", enabled: false });
    expect(isRelayActive()).toBe(false);
  });

  it("builds stream, fetch, and meta URLs without double-wrapping", () => {
    writeRelayConfig({ url: "https://cliamphelp.electriclab.net/", token: "tok123", enabled: true });
    expect(isRelayActive()).toBe(true);

    const stream = buildRelayStreamUrl("http://radio.example.com:8000/live", { icy: true, insecure: true });
    expect(stream).toBe(
      "https://cliamphelp.electriclab.net/stream?t=tok123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive&icy=1&insecure=1",
    );
    expect(isRelayedUrl(stream)).toBe(true);
    expect(buildRelayStreamUrl(stream)).toBe(stream);
    expect(unwrapRelayUrl(stream)).toBe("http://radio.example.com:8000/live");

    const plainStream = buildRelayStreamUrl("http://radio.example.com/a.aac");
    expect(withRelayIcyParam(plainStream)).toContain("icy=1");

    const fetchUrl = buildRelayFetchUrl("http://feeds.example.com/rss.xml");
    expect(fetchUrl).toBe(
      "https://cliamphelp.electriclab.net/fetch?t=tok123&u=http%3A%2F%2Ffeeds.example.com%2Frss.xml",
    );

    const metaUrl = buildRelayMetaUrl("http://radio.example.com:8000/live");
    expect(metaUrl).toBe(
      "https://cliamphelp.electriclab.net/meta?t=tok123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive",
    );
  });

  it("uses build-time VITE_DEFAULT_RELAY_* env defaults until overridden", () => {
    vi.stubEnv("VITE_DEFAULT_RELAY_URL", "https://cliamphelp.electriclab.net/");
    vi.stubEnv("VITE_DEFAULT_RELAY_TOKEN", " baked-token ");
    try {
      expect(isRelayActive()).toBe(true);
      expect(getActiveRelay()).toEqual({
        url: "https://cliamphelp.electriclab.net",
        token: "baked-token",
      });

      writeRelayConfig({ url: "https://cliamphelp.electriclab.net", token: "baked-token", enabled: false });
      expect(isRelayActive()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
