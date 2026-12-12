/**
 * Jellyfin & Emby providers — backed directly by upstream cliamp's Go Core
 * (`external/jellyfin`, `external/emby`, `internal/embyapi` inside
 * `cliamp-core.wasm`), replacing the broken hand-ported embyapi.ts client.
 */
import { goCoreCall } from "../core/goCore";
import type { Provider, ResolvedSource, Track } from "../core/types";
import { useServers, type ServerConfig } from "../store/servers";
import { registerProvider } from "./registry";

interface GoAlbumInfo {
  ID: string;
  Name: string;
  Artist?: string;
  ArtistID?: string;
  Year?: number;
  TrackCount?: number;
}

interface GoEmbyTrack {
  ID: string;
  Name: string;
  Artist?: string;
  AlbumArtist?: string;
  Album?: string;
  DurationSecs?: number;
  TrackNumber?: number;
  Year?: number;
}

function getCfg(kind: "jellyfin" | "emby"): ServerConfig {
  const c = useServers.getState().getConfig(kind);
  if (!c?.url || (!c.token && !(c.user && c.password))) {
    throw new Error(`${kind === "emby" ? "Emby" : "Jellyfin"} not configured`);
  }
  return c;
}

function toTrack(kind: "jellyfin" | "emby", t: GoEmbyTrack): Track {
  return {
    path: `${kind}://track/${t.ID}`,
    title: t.Name,
    artist: t.Artist || t.AlbumArtist,
    album: t.Album,
    year: t.Year || undefined,
    trackNumber: t.TrackNumber || undefined,
    durationSecs: t.DurationSecs || undefined,
    provider: kind,
    providerMeta: { itemId: t.ID },
  };
}

function makeClient(kind: "jellyfin" | "emby") {
  const call = <T>(op: string, extra: Record<string, unknown> = {}, overrideCfg?: ServerConfig): Promise<T> => {
    const c = overrideCfg ?? getCfg(kind);
    return goCoreCall<T>(`${kind}.${op}`, {
      url: c.url,
      token: c.token ?? "",
      userId: c.serverId ?? "",
      user: c.user ?? "",
      password: c.password ?? "",
      ...extra,
    });
  };

  return {
    async verify(config: ServerConfig): Promise<void> {
      if (!config.url || (!config.token && !(config.user && config.password))) {
        throw new Error(`Enter ${kind === "emby" ? "Emby" : "Jellyfin"} server URL and API key or username/password`);
      }
      await call("verify", {}, config);
    },
    async listAlbums(sort = "", offset = 0, limit = 100): Promise<{ id: string; name: string; artist?: string }[]> {
      const albums = (await call<GoAlbumInfo[]>("albums", { sort, offset, limit })) ?? [];
      return albums.map((a) => ({ id: a.ID, name: a.Name, artist: a.Artist }));
    },
    async listTracks(albumId: string): Promise<Track[]> {
      const tracks = (await call<GoEmbyTrack[]>("album_tracks", { id: albumId })) ?? [];
      return tracks.map((t) => toTrack(kind, t));
    },
    async search(query: string, limit = 50): Promise<Track[]> {
      const tracks = (await call<GoEmbyTrack[]>("search", { query, limit })) ?? [];
      return tracks.map((t) => toTrack(kind, t));
    },
    async streamUrl(itemId: string): Promise<string> {
      const res = await call<{ url: string }>("stream_url", { id: itemId });
      if (!res?.url) throw new Error("stream URL unavailable");
      return res.url;
    },
  };
}

export const jellyfinBrowse = makeClient("jellyfin");
export const embyBrowseClient = makeClient("emby");

function makeProvider(kind: "jellyfin" | "emby", name: string, browse: ReturnType<typeof makeClient>): Provider {
  return {
    id: kind,
    name,
    description: `Self-hosted ${name} server (upstream Go Core)`,
    capabilities: { browse: true, search: true, playlists: true },
    async resolveSource(track: Track): Promise<ResolvedSource> {
      const itemId = String(track.providerMeta?.itemId ?? track.path.replace(`${kind}://track/`, ""));
      if (!itemId) throw new Error("no item id");
      const url = await browse.streamUrl(itemId);
      return { url, seekable: true };
    },
  };
}

export const jellyfinProvider = makeProvider("jellyfin", "Jellyfin", jellyfinBrowse);
export const embyProvider = makeProvider("emby", "Emby", embyBrowseClient);
registerProvider(jellyfinProvider);
registerProvider(embyProvider);
