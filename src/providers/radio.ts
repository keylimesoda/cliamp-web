/**
 * Radio provider — live internet radio.
 *
 * Two catalogs, both CORS-open (verified):
 *   1. Built-in cliamp channels: https://radio.cliamp.stream/stations
 *      (each channel is a 24/7 live stream; sends Access-Control-Allow-Origin: *
 *       and exposes ICY metadata headers).
 *   2. Radio Browser directory: https://de1.api.radio-browser.info/json
 *      (countries, tags, station search; sends Access-Control-Allow-Origin: *).
 *
 * Every station resolves to a direct live stream URL — not seekable, no
 * gapless boundary, no track end. Browsers cannot set a custom User-Agent,
 * so the directory's `User-Agent: cliamp` convention is dropped (the API
 * does not require it).
 */
import type { Provider, ResolvedSource, Track } from "../core/types";
import { buildRelayStreamUrl, isRelayActive } from "../core/relay";
import { registerProvider } from "./registry";
import {
  filterHttpsReachableStations,
  loadStaticRadioHttpsMap,
  lookupKnownHttpsUpgrade,
} from "./radioHttps";

const API = "https://de1.api.radio-browser.info/json";
const BUILTIN = "https://radio.cliamp.stream/stations";
const FLASHBACK = "http://hd.matutos.com.br:8008/;stream.mp3";
// The broadcaster's own player uses this HTTPS endpoint.
const FLASHBACK_HTTPS = "https://stm1.matutos.com.br:8008/;";
const CURATED_HTTPS_OVERRIDES = new Set([FLASHBACK]);

/** Directory ordering (recon §9: Most Voted / Listened / Trending / Name / Random). */
export type RadioOrder = "votes" | "clickcount" | "clicktrend" | "name" | "random";
export const RADIO_ORDER_LABELS: Record<RadioOrder, string> = {
  votes: "Most Voted",
  clickcount: "Most Listened",
  clicktrend: "Trending",
  name: "By Name",
  random: "Random",
};

export interface RadioCountry {
  code: string;
  name: string;
  stationcount: number;
}
export interface RadioTag {
  name: string;
  stationcount: number;
}

interface ApiStation {
  name: string;
  url: string;
  url_resolved?: string;
  homepage?: string;
  favicon?: string;
  tags?: string;
  country?: string;
  countrycode?: string;
  state?: string;
  language?: string;
  codec?: string;
  bitrate?: number;
  votes?: number;
  clickcount?: number;
  clicktrend?: number;
  stationuuid?: string;
  lastcheckok?: number;
  ssl_error?: number;
}

function toTrack(s: ApiStation): Track {
  return {
    path: s.url,
    title: s.name,
    station: s.name,
    stream: true,
    live: true,
    artUrl: s.favicon || undefined,
    provider: "radio",
    providerMeta: {
      uuid: s.stationuuid,
      resolvedUrl: s.url_resolved,
      country: s.country,
      countrycode: s.countrycode,
      state: s.state,
      tags: s.tags,
      codec: s.codec,
      bitrate: s.bitrate,
      votes: s.votes,
      homepage: s.homepage,
      sslError: s.ssl_error,
    },
  };
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`radio API ${res.status}`);
  return (await res.json()) as T;
}

function searchParams(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  q.set("hidebroken", "true");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") q.set(k, String(v));
  }
  return q.toString();
}

export const radioProvider: Provider = {
  id: "radio",
  name: "Radio",
  description: "Internet radio — built-in channels + Radio Browser directory",
  capabilities: { browse: true, search: true },
  async resolveSource(track: Track): Promise<ResolvedSource> {
    // Use the directory's secure destination for HTTP redirects and playlists.
    // Keep the listed path as the station identity for favorites and history.
    const seekable = !track.live && !track.stream;
    const resolved = track.providerMeta?.resolvedUrl;
    const relayEnabled = isRelayActive();
    if (track.path === FLASHBACK) return { url: FLASHBACK_HTTPS, seekable };
    if (relayEnabled && track.providerMeta?.sslError === 1) {
      const target = typeof resolved === "string" && /^https?:\/\//i.test(resolved) ? resolved : track.path;
      return { url: buildRelayStreamUrl(target, { insecure: true }), seekable };
    }
    const httpsUpgrade = track.providerMeta?.httpsUpgradeUrl;
    if (typeof httpsUpgrade === "string" && httpsUpgrade.startsWith("https://")) {
      return { url: httpsUpgrade, seekable };
    }
    if (typeof resolved === "string" && resolved) {
      try {
        const url = new URL(resolved);
        if (url.username || url.password) return { url: track.path, seekable };
        if (url.protocol === "https:") {
          return { url: url.href, seekable };
        }
        if (url.protocol === "http:") {
          await loadStaticRadioHttpsMap();
          const upgraded = lookupKnownHttpsUpgrade(url.href);
          if (upgraded) return { url: upgraded, seekable };
          if (relayEnabled) return { url: buildRelayStreamUrl(url.href), seekable };
        }
        // For old playlist and redirect links, try HTTPS at the actual audio
        // endpoint. Upgrading the catalog URL alone can land on a playlist.
        if (/^http:\/\//i.test(track.path) && url.protocol === "http:" && url.href !== new URL(track.path).href) {
          url.protocol = "https:";
          return { url: url.href, seekable };
        }
      } catch { /* The directory can supply an empty or malformed URL. */ }
    }
    if (/^http:\/\//i.test(track.path)) {
      await loadStaticRadioHttpsMap();
      const upgraded = lookupKnownHttpsUpgrade(track.path);
      if (upgraded) return { url: upgraded, seekable };
      if (relayEnabled) return { url: buildRelayStreamUrl(track.path), seekable };
    }
    return { url: track.path, seekable };
  },
};

registerProvider(radioProvider);

export const radioBrowse = {
  /** Built-in cliamp channels (live streams). */
  async listBuiltins(): Promise<Track[]> {
    const data = await getJson<{ stations: { id: string; name: string; description?: string; genre?: string; stream: string; tracks?: number; tracks_url?: string }[] }>(BUILTIN);
    return data.stations.filter((s) => s.id && /^https?:\/\//.test(s.stream)).map((s) => ({
      path: s.stream,
      title: s.name,
      station: s.name,
      genre: s.genre,
      stream: true,
      live: true,
      provider: "radio",
      providerMeta: { builtin: s.id, description: s.description, trackCount: s.tracks, tracksUrl: s.tracks_url },
    }));
  },

  /** Some cliamp channels expose seekable songs alongside the live stream. */
  async channelTracks(channel: Track): Promise<Track[]> {
    const url = channel.providerMeta?.tracksUrl;
    if (typeof url !== "string" || !/^https?:\/\//.test(url) || !channel.providerMeta?.trackCount) return [channel];
    const data = await getJson<{ tracks: { url: string; title: string; artist?: string; album?: string; duration?: number }[] }>(url);
    const tracks = data.tracks.filter((s) => /^https?:\/\//.test(s.url)).map((s) => ({
      path: s.url, title: s.title, artist: s.artist, album: s.album,
      durationSecs: s.duration, provider: "radio", station: channel.title,
      providerMeta: { builtin: channel.providerMeta?.builtin },
    }));
    if (!tracks.length) throw new Error("This channel has no songs");
    return tracks;
  },

  async listenerCounts(): Promise<Record<string, number>> {
    type Stats = { stations: Record<string, { active_listeners?: number }> };
    const [live, songs] = await Promise.allSettled([
      getJson<Stats>("https://radio.cliamp.stream/statistics"),
      getJson<Stats>("https://radio.cliamp.stream/tracks/statistics"),
    ]);
    if (live.status === "rejected") throw live.reason;
    const counts: Record<string, number> = {};
    for (const result of [live, songs]) {
      if (result.status !== "fulfilled") continue;
      for (const [id, s] of Object.entries(result.value.stations)) counts[id] = (counts[id] ?? 0) + (s.active_listeners ?? 0);
    }
    return counts;
  },

  /** Directory countries (for country browse). */
  async listCountries(): Promise<RadioCountry[]> {
    const data = await getJson<{ name: string; iso_3166_1: string; stationcount: number }[]>(`${API}/countries`);
    return data
      .filter((c) => c.stationcount > 0)
      .map((c) => ({ code: c.iso_3166_1, name: c.name, stationcount: c.stationcount }));
  },

  /** Directory tags sorted by station count. */
  async listTags(): Promise<RadioTag[]> {
    const data = await getJson<{ name: string; stationcount: number }[]>(
      `${API}/tags?order=stationcount&reverse=true&hidebroken=true&limit=100000`,
    );
    return data.map((t) => ({ name: t.name, stationcount: t.stationcount }));
  },

  /** Search stations by name. */
  async searchStations(query: string, limit = 50): Promise<Track[]> {
    const data = await getJson<ApiStation[]>(
      `${API}/stations/search?${searchParams({ name: query, limit })}`,
    );
    return filterHttpsReachableStations(data.map(toTrack), CURATED_HTTPS_OVERRIDES);
  },

  /** Stations in a country/region, ordered. */
  async stationsForCountry(code: string, order: RadioOrder = "votes", limit = 200): Promise<Track[]> {
    const data = await getJson<ApiStation[]>(
      `${API}/stations/search?${searchParams({ countrycode: code, order, reverse: order === "name" ? "false" : "true", limit })}`,
    );
    return filterHttpsReachableStations(data.map(toTrack), CURATED_HTTPS_OVERRIDES);
  },

  /** Stations matching an exact tag, ordered. */
  async stationsForTag(tag: string, order: RadioOrder = "votes", limit = 200): Promise<Track[]> {
    const data = await getJson<ApiStation[]>(
      `${API}/stations/search?${searchParams({ tag, tagExact: "true", order, reverse: order === "name" ? "false" : "true", limit })}`,
    );
    return filterHttpsReachableStations(data.map(toTrack), CURATED_HTTPS_OVERRIDES);
  },
};
