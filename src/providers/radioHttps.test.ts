import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../core/types";
import {
  filterHttpsReachableStations,
  isBareIpHost,
  lookupKnownHttpsUpgrade,
  resetRadioHttpsStateForTests,
  setStaticRadioHttpsMapForTests,
} from "./radioHttps";
import { radioProvider } from "./radio";

const mockFetch = vi.fn();

function makeStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
}

function station(title: string, path: string, extraMeta: Record<string, unknown> = {}): Track {
  return {
    path,
    title,
    station: title,
    live: true,
    stream: true,
    provider: "radio",
    providerMeta: extraMeta,
  };
}

describe("radioHttps reachability filter & upgrade resolver", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
    vi.stubGlobal("localStorage", makeStorage());
    resetRadioHttpsStateForTests();
  });

  afterEach(() => {
    resetRadioHttpsStateForTests();
    vi.unstubAllGlobals();
  });

  it("detects bare IPv4 and IPv6 hostnames", () => {
    expect(isBareIpHost("91.218.212.84")).toBe(true);
    expect(isBareIpHost("[::1]")).toBe(true);
    expect(isBareIpHost("2001:db8::1")).toBe(true);
    expect(isBareIpHost("stream.zeno.fm")).toBe(false);
    expect(isBareIpHost("24293.live.streamtheworld.com")).toBe(false);
  });

  it("returns HTTPS-only lists immediately without touching fetch", async () => {
    const input = [
      station("Secure A", "https://a.example/live"),
      station("Secure B", "http://legacy.example/pls", { resolvedUrl: "https://b.example/live" }),
    ];
    const out = await filterHttpsReachableStations(input);
    expect(out).toHaveLength(2);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("applies curated overrides, drops bare IPs and ssl_error, and resolves static map hits in 0 probes", async () => {
    setStaticRadioHttpsMapForTests({
      version: 1,
      ok: ["stream.zeno.fm"],
      p443: ["24293.live.streamtheworld.com:3690"],
      bad: ["live02.rfi.fr"],
    });
    const flash = "http://hd.matutos.com.br:8008/;stream.mp3";
    const input = [
      station("Flashback", flash),
      station("Bare IP", "http://91.218.212.84:8000/radionv.mp3"),
      station("SSL err", "https://expired.example/live", { sslError: 1 }),
      station("MoE Lofi", "http://stream.zeno.fm/3u1qndyk8rhvv"),
      station("977 Country", "http://24293.live.streamtheworld.com:3690/977_COUNTRY_SC"),
      station("RFI Blocked", "http://live02.rfi.fr/rfiafrique-64.mp3"),
    ];
    const out = await filterHttpsReachableStations(input, new Set([flash]));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(out.map((t) => t.title)).toEqual(["Flashback", "MoE Lofi", "977 Country"]);
    expect(out[1].providerMeta?.httpsUpgradeUrl).toBe("https://stream.zeno.fm/3u1qndyk8rhvv");
    expect(out[2].providerMeta?.httpsUpgradeUrl).toBe("https://24293.live.streamtheworld.com/977_COUNTRY_SC");
  });

  it("probes cache-missed HTTP hosts once per host:port, rescues :443, and caches results", async () => {
    setStaticRadioHttpsMapForTests({ version: 1, ok: [], p443: [], bad: [] });
    mockFetch.mockImplementation(async (url: string) => {
      if (url === "https://good.example/a" || url === "https://good.example/b") return new Response();
      if (url === "https://rescue.example:8000/live") throw new TypeError("TLS handshake failed");
      if (url === "https://rescue.example/live") return new Response();
      throw new TypeError("Failed to fetch");
    });

    const input = [
      station("Good 1", "http://good.example/a"),
      station("Good 2", "http://good.example/b"),
      station("Rescued 443", "http://rescue.example:8000/live"),
      station("Dead Host", "http://dead.example:9000/stream"),
    ];

    const first = await filterHttpsReachableStations(input);
    expect(first.map((t) => t.title)).toEqual(["Good 1", "Good 2", "Rescued 443"]);
    expect(first[2].providerMeta?.httpsUpgradeUrl).toBe("https://rescue.example/live");
    // good.example probed once (deduped), rescue probed twice (:8000 + :443), dead probed twice (:9000 + :443)
    expect(mockFetch).toHaveBeenCalledTimes(5);

    // Second call uses localStorage cache: zero additional fetches!
    mockFetch.mockClear();
    const second = await filterHttpsReachableStations(input);
    expect(second.map((t) => t.title)).toEqual(["Good 1", "Good 2", "Rescued 443"]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("caches timed-out probes for 24h instead of 7d", async () => {
    setStaticRadioHttpsMapForTests({ version: 1, ok: [], p443: [], bad: [] });
    mockFetch.mockImplementation((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
    );

    const out = await filterHttpsReachableStations(
      [station("Slow Dead", "http://slow-timeout.example/live")],
      new Set(),
      { timeoutMs: 25 },
    );
    expect(out).toEqual([]);
    const raw = JSON.parse(localStorage.getItem("cliamp-web:radio-https-cache:v1") || "{}");
    expect(raw["slow-timeout.example"]?.status).toBe("bad");
    const ttl = raw["slow-timeout.example"].exp - Date.now();
    expect(ttl).toBeGreaterThan(23 * 3600_000);
    expect(ttl).toBeLessThanOrEqual(24 * 3600_000 + 5000);
  });

  it("upgrades saved favorites via radioProvider.resolveSource when host is in p443 map", async () => {
    setStaticRadioHttpsMapForTests({
      version: 1,
      ok: [],
      p443: ["radio.mosaiquefm.net:8000"],
      bad: [],
    });
    expect(lookupKnownHttpsUpgrade("http://radio.mosaiquefm.net:8000/mosalive")).toBe(
      "https://radio.mosaiquefm.net/mosalive",
    );
    const savedFavorite = station("Mosaique", "http://radio.mosaiquefm.net:8000/mosalive");
    const resolved = await radioProvider.resolveSource(savedFavorite);
    expect(resolved).toEqual({ url: "https://radio.mosaiquefm.net/mosalive", seekable: false });
  });
});
