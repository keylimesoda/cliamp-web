/**
 * Token-free artwork references & secret scrubbing.
 *
 * Self-hosted servers (Plex, Navidrome) require auth tokens/salted hashes to
 * fetch artwork. Embedding signed URLs into Track.artUrl leaks credentials into
 * localStorage (favorites, history, saved playlists, session). Instead, store
 * token-free `plex-art://` / `navidrome-art://` refs and sign on demand.
 */
import type { Track } from "./types";
import { buildRelayFetchUrl, isRelayActive } from "./relay";

const resolvers = new Map<string, (ref: string) => string | undefined>();

export function registerArtworkResolver(scheme: string, fn: (ref: string) => string | undefined): void {
  resolvers.set(scheme, fn);
}

/** Resolve a stored artwork reference into a fetchable URL (or undefined). */
export function resolveArtworkUrl(artUrl: string | undefined): string | undefined {
  if (!artUrl) return undefined;
  const idx = artUrl.indexOf("://");
  if (idx > 0) {
    const scheme = artUrl.slice(0, idx).toLowerCase();
    const fn = resolvers.get(scheme);
    if (fn) return fn(artUrl);
  }
  if (hasEmbeddedAuthParams(artUrl)) return undefined;
  if (isRelayActive() && /^http:\/\//i.test(artUrl)) {
    return buildRelayFetchUrl(artUrl);
  }
  return artUrl;
}

/** True when a legacy HTTP(S) URL embeds Plex or Subsonic auth query params. */
export function hasEmbeddedAuthParams(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const q = new URL(url).searchParams;
    if (q.has("X-Plex-Token")) return true;
    if (q.has("t") && q.has("s") && q.has("u")) return true;
    if (q.has("token") || q.has("api_key") || q.has("ApiKey")) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Scrub legacy credential-bearing artUrls before reading/writing persistent
 * stores, converting recognizable Plex/Navidrome URLs to token-free refs when
 * possible and stripping unknown credentialed URLs.
 */
export function scrubArtworkUrl(artUrl: string | undefined, track?: Partial<Track>): string | undefined {
  if (!artUrl) return undefined;
  if (!hasEmbeddedAuthParams(artUrl)) return artUrl;
  try {
    const parsed = new URL(artUrl);
    if (parsed.searchParams.has("X-Plex-Token")) {
      const serverId = typeof track?.providerMeta?.serverId === "string" ? track.providerMeta.serverId : "";
      if (parsed.pathname) {
        return `plex-art://${encodeURIComponent(serverId)}/${encodeURIComponent(parsed.pathname)}`;
      }
      return undefined;
    }
    if (parsed.pathname.endsWith("/rest/getCoverArt")) {
      const id = parsed.searchParams.get("id");
      if (id) return `navidrome-art://${encodeURIComponent(id)}`;
      return undefined;
    }
  } catch {
    // fall through
  }
  return undefined;
}

export function scrubTrackSecrets<T extends Track>(track: T): T {
  const scrubbed = scrubArtworkUrl(track.artUrl, track);
  if (scrubbed === track.artUrl) return track;
  return { ...track, artUrl: scrubbed };
}
