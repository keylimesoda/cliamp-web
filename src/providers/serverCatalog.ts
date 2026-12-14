import type { ServerConfig } from "../store/servers";
import { verifyNavidromeConfig } from "./navidrome";
import { verifyAudiobookshelfConfig } from "./audiobookshelf";
import { verifyPlexConfig } from "./plexConnection";
import { jellyfinBrowse, embyBrowseClient } from "./jellyfin";
import { lyrionWasm, ibroadcastWasm } from "./wasmProvider";

// Expose all browser-capable self-hosted & cloud servers supported by native cliamp.
export const SERVER_CATALOG = [
  { id: "navidrome", name: "Navidrome" },
  { id: "plex", name: "Plex" },
  { id: "jellyfin", name: "Jellyfin" },
  { id: "emby", name: "Emby" },
  { id: "audiobookshelf", name: "Audiobookshelf" },
  { id: "lyrion", name: "Lyrion" },
  { id: "ibroadcast", name: "iBroadcast" },
] as const;
export type AvailableServerId = typeof SERVER_CATALOG[number]["id"];

export async function verifyServerConfig(id: AvailableServerId, config: ServerConfig): Promise<void> {
  const url = new URL(config.url);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Enter an HTTP or HTTPS server URL");
  if (id === "navidrome") await verifyNavidromeConfig(config);
  else if (id === "plex") await verifyPlexConfig(config);
  else if (id === "jellyfin") await jellyfinBrowse.verify(config);
  else if (id === "emby") await embyBrowseClient.verify(config);
  else if (id === "audiobookshelf") await verifyAudiobookshelfConfig(config);
  else if (id === "lyrion") await lyrionWasm.browse.verify(config);
  else if (id === "ibroadcast") await ibroadcastWasm.browse.verify(config);
  else throw new Error("Server sign-in is not available");
}
