import { useEffect, useState } from "react";
import type { Track } from "../core/types";
import { usePlayerStore } from "../store/player";
import { useFavoritesStore } from "../store/favorites";
import { useServers, type ServerId } from "../store/servers";
import { useAsync } from "./useAsync";
import { jellyfinBrowse, embyBrowseClient } from "../providers/jellyfin";
import { plexBrowse } from "../providers/plex";
import ProgressLabel from "./ProgressLabel";
import { useListening } from "../store/listening";
import { findProgress } from "../core/listening";
import { absBrowse } from "../providers/audiobookshelf";
import { lyrionWasm, ibroadcastWasm } from "../providers/wasmProvider";

interface Node { id: string; name: string; hint?: string; }

type View =
  | { level: 0 }
  | { level: 1; top: Node }
  | { level: 2; top: Node; sub: Node };

function Row({ label, hint, marker = "▸", onClick, onFav, faved, track }: {
  label: string; hint?: string; marker?: string; onClick?: () => void; onFav?: () => void; faved?: boolean; track?: Track;
}) {
  return (
    <div
      className="row"
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={label}
      onKeyDown={onClick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } } : undefined}
    >
      <span className="marker" aria-hidden>{marker}</span>
      <span className="title">{label}{track ? <ProgressLabel track={track} /> : null}</span>
      {hint ? <span className="dur">{hint}</span> : null}
      {onFav ? (
        <button
          type="button"
          className={"save-toggle" + (faved ? " is-fav" : "")}
          aria-label="favorite"
          onClick={(e) => { e.stopPropagation(); onFav(); }}
        >
          ★
        </button>
      ) : null}
    </div>
  );
}

/**
 * Unified browser for Jellyfin / Emby / Plex / Audiobookshelf / Lyrion.
 * Surfaces server errors, debounces search, and searches all ABS libraries.
 */
export default function ServerBrowser({ id, onBack }: { id: ServerId; onBack: () => void }) {
  const loadPlaylist = usePlayerStore((s) => s.loadPlaylist);
  const progress = useListening((s) => s.entries);
  const favorites = useFavoritesStore();
  const configured = useServers((s) => s.isConfigured(id, true));
  const [view, setView] = useState<View>({ level: 0 });
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setQuery(queryInput.trim()), 250);
    return () => clearTimeout(t);
  }, [queryInput]);

  const isEmby = id === "jellyfin" || id === "emby";
  const emby = id === "emby" ? embyBrowseClient : jellyfinBrowse;

  const tops = useAsync<Node[]>(
    () => {
      if (!configured || view.level !== 0) return Promise.resolve([]);
      if (isEmby) return emby.listAlbums().then((a) => a.map((x) => ({ id: x.id, name: x.name, hint: x.artist })));
      if (id === "plex") return plexBrowse.sections().then((s) => s.filter((x) => x.type === "artist" || x.type === "album").map((x) => ({ id: x.key, name: x.title })));
      if (id === "audiobookshelf") return absBrowse.libraries().then((l) => l.map((x) => ({ id: x.id, name: x.name })));
      if (id === "ibroadcast") return ibroadcastWasm.browse.artists().then((a) => a.map((x) => ({ id: x.id, name: x.name })));
      return lyrionWasm.browse.artists().then((a) => a.map((x) => ({ id: x.id, name: x.name })));
    },
    configured && view.level === 0 && !query ? "tops" : "",
  );

  const mids = useAsync<Node[]>(
    () => {
      if (view.level !== 1 || !configured) return Promise.resolve([]);
      if (id === "audiobookshelf") return absBrowse.items(view.top.id).then((items) => items.map((it) => ({ id: it.id, name: it.title, hint: it.author })));
      if (id === "lyrion") return lyrionWasm.browse.artistAlbums(view.top.id).then((als) => als.map((al) => ({ id: al.id, name: al.name, hint: al.artist })));
      if (id === "ibroadcast") return ibroadcastWasm.browse.artistAlbums(view.top.id).then((als) => als.map((al) => ({ id: al.id, name: al.name, hint: al.artist })));
      return Promise.resolve([]);
    },
    view.level === 1 && !query ? "mid:" + view.top.id : "",
  );

  const tracks = useAsync<Track[]>(
    () => {
      if (!configured || query) return Promise.resolve([]);
      if (view.level === 1) {
        if (isEmby) return emby.listTracks(view.top.id);
        if (id === "plex") return plexBrowse.sectionTracks(view.top.id);
      }
      if (view.level === 2) {
        if (id === "audiobookshelf") return absBrowse.tracks(view.sub.id);
        if (id === "lyrion") return lyrionWasm.browse.albumTracks(view.sub.id);
        if (id === "ibroadcast") return ibroadcastWasm.browse.albumTracks(view.sub.id);
      }
      return Promise.resolve([]);
    },
    !query && (view.level === 1 || view.level === 2) ? "trk:" + (view.level === 1 ? view.top.id : view.sub?.id) : "",
  );

  const results = useAsync<Track[]>(
    async () => {
      if (!query || !configured) return [];
      if (isEmby) return emby.search(query);
      if (id === "plex") return plexBrowse.search(query);
      if (id === "lyrion") return lyrionWasm.browse.search(query);
      if (id === "ibroadcast") return ibroadcastWasm.browse.search(query);
      if (id === "audiobookshelf") {
        // Search the currently open library, or across all libraries from root.
        if (view.level !== 0) return absBrowse.search(view.top.id, query);
        const libs = await absBrowse.libraries();
        const found = await Promise.all(libs.map((l) => absBrowse.search(l.id, query).catch(() => [])));
        return found.flat();
      }
      return [];
    },
    query && configured ? `srch:${view.level !== 0 ? view.top.id : "all"}:${query}` : "",
  );

  const busy = query ? results.busy : view.level === 0 ? tops.busy : view.level === 1 ? (isEmby || id === "plex" ? tracks.busy : mids.busy) : tracks.busy;
  const error = query ? results.error : view.level === 0 ? tops.error : view.level === 1 ? (isEmby || id === "plex" ? tracks.error : mids.error) : tracks.error;
  const list = query ? results.data ?? [] : view.level === 0 ? tops.data ?? [] : view.level === 1 && (isEmby || id === "plex") ? tracks.data ?? [] : view.level === 1 ? mids.data ?? [] : tracks.data ?? [];
  const crumb = query ? `“${query}”` : view.level === 0 ? "Library" : view.level === 1 ? view.top.name : view.sub.name;
  const goBack = () => {
    if (queryInput) setQueryInput("");
    else if (view.level === 2) setView({ level: 1, top: view.top });
    else if (view.level === 1) setView({ level: 0 });
    else onBack();
  };

  const title = id.toUpperCase().split("").join(" ");
  const isTracks = Boolean(query) || view.level === 2 || (view.level === 1 && (isEmby || id === "plex"));
  const playTrackList = (items: Track[], index: number) => void loadPlaylist(items, index);
  const resumeIndex = (items: Track[]) => {
    let best = 0; let bestAt = 0;
    items.forEach((t, i) => {
      const p = findProgress(progress, t);
      if (p && !p.completed && p.updatedAt > bestAt) { best = i; bestAt = p.updatedAt; }
    });
    return best;
  };

  return (
    <div className="app source-browser">
      <div className="app-titlebar">
        <button type="button" onClick={goBack} aria-label="Back">Back</button>
        <h1 className="app-title">{title}</h1>
        <span className="screen-label">{crumb}</span>
      </div>

      {configured && (
        <input
          type="search"
          value={queryInput}
          placeholder={`Search ${id}…`}
          onChange={(e) => setQueryInput(e.target.value)}
          style={{
            width: "100%",
            minHeight: "var(--tap-min)",
            padding: "0.5rem 0.8rem",
            fontFamily: "inherit",
            fontSize: "var(--fs-md)",
            color: "var(--text)",
            background: "var(--bg-sunken)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius)",
          }}
        />
      )}

      <div className="panel scroll-panel" style={{ padding: "0.4rem" }}>
        {!configured ? (
          <div className="dim" style={{ padding: "var(--pad)" }}>Not configured. Open Servers to connect.</div>
        ) : busy ? (
          <div className="dim" style={{ padding: "var(--pad)" }}>loading…</div>
        ) : error ? (
          <div className="is-error" role="alert" style={{ padding: "var(--pad)" }}>{error}</div>
        ) : list.length === 0 ? (
          <div className="dim" style={{ padding: "var(--pad)" }}>empty</div>
        ) : isTracks ? (
          <div className="list">
            {id === "audiobookshelf" && !query && (list as Track[]).length > 1 && (
              <button type="button" className="btn-accent" onClick={() => playTrackList(list as Track[], resumeIndex(list as Track[]))}>
                Resume book / play all
              </button>
            )}
            {(list as Track[]).map((t, idx) => (
              <Row
                key={t.path}
                label={t.title}
                hint={t.artist}
                marker="♫"
                track={t}
                onClick={() => playTrackList(list as Track[], idx)}
                onFav={() => favorites.toggle(t)}
                faved={favorites.tracks.some((f) => f.path === t.path)}
              />
            ))}
          </div>
        ) : (
          <div className="list">
            {(list as Node[]).map((n) => (
              <Row
                key={n.id}
                label={n.name}
                hint={n.hint}
                onClick={() =>
                  view.level === 0
                    ? setView({ level: 1, top: n })
                    : setView({ level: 2, top: view.top, sub: n })
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
