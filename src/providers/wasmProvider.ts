/**
 * Generic browser adapter for upstream cliamp ABI 1 Wasm providers
 * (e.g., cliamp/provider-audiobookshelf, cliamp/provider-lyrion).
 *
 * Bridges upstream's `provider.*` JSON RPC contract into cliamp-web's
 * Provider registry, server verification, browsing, search, and playback
 * progress reporting — without hand-porting provider wire protocols in TS.
 */
import type { Provider, ResolvedSource, Track } from "../core/types";
import type { ServerConfig, ServerId } from "../store/servers";
import { useServers } from "../store/servers";
import { wasmHost } from "../wasm/host";
import { registerProvider } from "./registry";
import { syncIBroadcastCredentialsToWasm } from "./ibroadcastAuth";

interface WasmTrackItem {
  id?: string;
  path?: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
  track_number?: number;
  duration?: number;
  stream?: boolean;
  live?: boolean;
  album_art_url?: string;
  rating?: number;
  favorite?: boolean;
  unplayable?: boolean;
  restricted?: boolean;
  meta?: Record<string, string>;
}

interface WasmArtistInfo {
  ID?: string;
  id?: string;
  Name?: string;
  name?: string;
  AlbumCount?: number;
  albumCount?: number;
}

interface WasmAlbumInfo {
  ID?: string;
  id?: string;
  Name?: string;
  name?: string;
  Artist?: string;
  artist?: string;
  ArtistID?: string;
  Year?: number;
  TrackCount?: number;
}

interface WasmPlaylistInfo {
  ID?: string;
  id?: string;
  Name?: string;
  name?: string;
  TrackCount?: number;
}

interface WasmResolveResult {
  url?: string;
  segments?: string[];
  buffered?: boolean;
  stream?: string;
  size?: number;
}

function syncServerToWasm(pluginId: string, config: ServerConfig): void {
  if (pluginId === "ibroadcast") {
    syncIBroadcastCredentialsToWasm(config);
    return;
  }
  const cfg: Record<string, string> = { url: config.url };
  if (config.user) cfg.user = config.user;
  if (config.libraries?.length) cfg.libraries = config.libraries.join(",");
  wasmHost.setConfig(pluginId, cfg);

  const creds: Record<string, unknown> = {};
  if (config.token) creds.token = config.token;
  if (config.password) creds.password = config.password;
  wasmHost.setCredentials(pluginId, creds);
}

function toTrack(pluginId: string, item: WasmTrackItem): Track {
  const id = item.id ?? "";
  const rawPath = item.path || (id ? `plugin://${pluginId}/${encodeURIComponent(id)}` : "");
  const meta: Record<string, unknown> = {
    ...(item.meta ?? {}),
    "plugin.id": pluginId,
    "plugin.track": id,
  };
  return {
    path: rawPath,
    title: item.title || id || rawPath,
    artist: item.artist || undefined,
    album: item.album || undefined,
    genre: item.genre || undefined,
    year: item.year || undefined,
    trackNumber: item.track_number || undefined,
    durationSecs: item.duration || undefined,
    stream: item.stream || undefined,
    live: item.live || undefined,
    artUrl: item.album_art_url || undefined,
    rating: item.rating || undefined,
    favorite: item.favorite || undefined,
    provider: pluginId,
    kind: pluginId === "audiobookshelf" ? "audiobook" : undefined,
    providerMeta: meta,
  };
}

function toGoTrack(t: Track): Record<string, unknown> {
  const meta: Record<string, string> = {};
  if (t.providerMeta) {
    for (const [k, v] of Object.entries(t.providerMeta)) {
      if (v !== undefined && v !== null) meta[k] = String(v);
    }
  }
  return {
    Path: t.path,
    Title: t.title,
    Artist: t.artist ?? "",
    Album: t.album ?? "",
    Genre: t.genre ?? "",
    Year: t.year ?? 0,
    TrackNumber: t.trackNumber ?? 0,
    Stream: Boolean(t.stream),
    Realtime: Boolean(t.live),
    DurationSecs: t.durationSecs ?? 0,
    AlbumArtURL: t.artUrl ?? "",
    ProviderMeta: meta,
  };
}

export interface WasmServerBrowse {
  verify(config: ServerConfig): Promise<void>;
  playlists(): Promise<{ id: string; name: string; count?: number }[]>;
  playlistTracks(id: string): Promise<Track[]>;
  artists(): Promise<{ id: string; name: string; count?: number }[]>;
  artistAlbums(artistId: string): Promise<{ id: string; name: string; artist?: string; year?: number }[]>;
  albums(sort?: string, offset?: number, limit?: number): Promise<{ id: string; name: string; artist?: string; year?: number }[]>;
  albumTracks(albumId: string): Promise<Track[]>;
  search(query: string, limit?: number): Promise<Track[]>;
  reportProgress?(track: Track, positionSecs: number): Promise<void>;
}

export function createWasmProvider(
  pluginId: string,
  name: string,
  description: string,
  opts: { register?: boolean } = {},
): {
  provider: Provider;
  browse: WasmServerBrowse;
} {
  const syncFromStore = () => {
    const c = useServers.getState().getConfig(pluginId as ServerId);
    if (!c?.url) throw new Error(`${name} not configured`);
    syncServerToWasm(pluginId, c);
  };

  const call = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    await wasmHost.init();
    syncFromStore();
    return wasmHost.invoke<T>(method.includes(".") ? pluginId : pluginId, method, { view: pluginId, ...params });
  };

  const provider: Provider = {
    id: pluginId,
    name,
    description,
    capabilities: { browse: true, search: true, playlists: true },
    async resolveSource(track: Track): Promise<ResolvedSource> {
      const id = String(track.providerMeta?.["plugin.track"] ?? "");
      const res = await call<WasmResolveResult>("provider.resolve", { id, uri: track.path });
      if (res?.url) {
        return { url: res.url, seekable: !track.live };
      }
      throw new Error(`${name}: stream resolution returned no direct URL`);
    },
  };

  if (opts.register !== false) registerProvider(provider);

  const browse: WasmServerBrowse = {
    async verify(config: ServerConfig): Promise<void> {
      await wasmHost.init();
      syncServerToWasm(pluginId, config);
      // For iBroadcast, command.check is offline-only, so verify live auth via provider.artists.
      if (pluginId === "ibroadcast") {
        await wasmHost.invoke(pluginId, "provider.artists", { view: pluginId }, 15_000);
        return;
      }
      // Upstream provider-audiobookshelf & provider-lyrion expose command "check"
      // and fall back to provider.artists / provider.albums verification.
      try {
        await wasmHost.invoke(pluginId, "command.check", {}, 15_000);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/unknown|unsupported/i.test(msg)) {
          await wasmHost.invoke(pluginId, "provider.albums", { view: pluginId, sort: "", offset: 0, limit: 1 }, 15_000);
        } else {
          throw e;
        }
      }
    },
    async playlists() {
      const rows = (await call<WasmPlaylistInfo[]>("provider.playlists")) ?? [];
      return rows.map((r) => ({ id: r.ID ?? r.id ?? "", name: r.Name ?? r.name ?? "Untitled", count: r.TrackCount }));
    },
    async playlistTracks(id: string) {
      const rows = (await call<WasmTrackItem[]>("provider.tracks", { id })) ?? [];
      return rows.map((r) => toTrack(pluginId, r));
    },
    async artists() {
      const rows = (await call<WasmArtistInfo[]>("provider.artists")) ?? [];
      return rows.map((r) => ({ id: r.ID ?? r.id ?? "", name: r.Name ?? r.name ?? "Unknown", count: r.AlbumCount ?? r.albumCount }));
    },
    async artistAlbums(artistId: string) {
      const rows = (await call<WasmAlbumInfo[]>("provider.artist_albums", { id: artistId })) ?? [];
      return rows.map((r) => ({ id: r.ID ?? r.id ?? "", name: r.Name ?? r.name ?? "Untitled", artist: r.Artist ?? r.artist, year: r.Year }));
    },
    async albums(sort = "", offset = 0, limit = 100) {
      const rows = (await call<WasmAlbumInfo[]>("provider.albums", { sort, offset, limit })) ?? [];
      return rows.map((r) => ({ id: r.ID ?? r.id ?? "", name: r.Name ?? r.name ?? "Untitled", artist: r.Artist ?? r.artist, year: r.Year }));
    },
    async albumTracks(albumId: string) {
      const rows = (await call<WasmTrackItem[]>("provider.album_tracks", { id: albumId })) ?? [];
      return rows.map((r) => toTrack(pluginId, r));
    },
    async search(query: string, limit = 50) {
      const rows = (await call<WasmTrackItem[]>("provider.search", { query, limit })) ?? [];
      return rows.map((r) => toTrack(pluginId, r));
    },
    async reportProgress(track: Track, positionSecs: number) {
      await call("provider.progress", { track: toGoTrack(track), position: positionSecs });
    },
  };

  return { provider, browse };
}

export const lyrionWasm = createWasmProvider("lyrion", "Lyrion", "Lyrion Music Server (upstream Wasm provider)");
export const audiobookshelfWasm = createWasmProvider("audiobookshelf", "Audiobookshelf", "Audiobookshelf server (upstream Wasm provider)", { register: false });
export const ibroadcastWasm = createWasmProvider("ibroadcast", "iBroadcast", "iBroadcast cloud library (upstream Wasm provider)");
