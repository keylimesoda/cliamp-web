import { useEffect, useState } from "react";
import { navidromeBrowse } from "../providers/navidrome";
import { usePlayerStore } from "../store/player";
import { useFavoritesStore } from "../store/favorites";
import type { Track } from "../core/types";
import { useAsync } from "./useAsync";

type AlbumSort = "newest" | "random" | "alphabeticalByName" | "alphabeticalByArtist" | "frequent" | "recent" | "highest" | "starred";

const ALBUM_SORTS: { id: AlbumSort; label: string }[] = [
  { id: "newest", label: "Newest" },
  { id: "random", label: "Random" },
  { id: "alphabeticalByName", label: "A–Z" },
  { id: "alphabeticalByArtist", label: "Artist" },
  { id: "recent", label: "Recent" },
  { id: "frequent", label: "Most Played" },
  { id: "highest", label: "Top Rated" },
  { id: "starred", label: "Starred" },
];

type View =
  | { kind: "home" }
  | { kind: "albums"; parent: View }
  | { kind: "playlists"; parent: View }
  | { kind: "playlist"; id: string; name: string; parent: View }
  | { kind: "artist"; id: string; name: string; parent: View }
  | { kind: "album"; id: string; name: string; parent: View }
  | { kind: "search"; query: string; parent: View };

interface Album { id: string; name: string; artist: string; year?: number; }

function Row({ label, hint, onClick }: { label: string; hint?: string; onClick?: () => void }) {
  return (
    <div
      className="row"
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={label}
      onKeyDown={onClick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } } : undefined}
    >
      <span className="marker" aria-hidden>▸</span>
      <span className="title">{label}</span>
      {hint ? <span className="dur">{hint}</span> : null}
    </div>
  );
}

/**
 * Navidrome browser — artists → albums → tracks, sortable global albums
 * (including random), playlists, and debounced search.
 */
export default function NavidromeBrowser({ onBack }: { onBack: () => void }) {
  const loadPlaylist = usePlayerStore((s) => s.loadPlaylist);
  const favorites = useFavoritesStore();
  const [view, setView] = useState<View>({ kind: "home" });
  const [albumSort, setAlbumSort] = useState<AlbumSort>("newest");
  const [queryInput, setQueryInput] = useState("");

  useEffect(() => {
    const trimmed = queryInput.trim();
    const t = setTimeout(() => {
      setView((cur) => {
        const previous = cur.kind === "search" ? cur.parent : cur;
        return trimmed ? { kind: "search", query: trimmed, parent: previous } : previous;
      });
    }, 250);
    return () => clearTimeout(t);
  }, [queryInput]);

  const artists = useAsync(
    () => (view.kind === "home" ? navidromeBrowse.listArtists() : Promise.resolve([])),
    view.kind === "home" ? "artists" : "",
  );
  const albums = useAsync<Album[]>(
    () => (view.kind === "albums" ? navidromeBrowse.listAlbums(100, albumSort) : Promise.resolve([])),
    view.kind === "albums" ? `albums:${albumSort}` : "",
  );
  const playlists = useAsync<{ id: string; name: string }[]>(
    () => (view.kind === "playlists" ? navidromeBrowse.listPlaylists() : Promise.resolve([])),
    view.kind === "playlists" ? "playlists" : "",
  );
  const playlistTracks = useAsync<Track[]>(
    () => (view.kind === "playlist" ? navidromeBrowse.playlistTracks(view.id) : Promise.resolve([])),
    view.kind === "playlist" ? "pl:" + view.id : "",
  );
  const artistAlbums = useAsync<Album[]>(
    () => (view.kind === "artist" ? navidromeBrowse.albumsForArtist(view.id) : Promise.resolve([])),
    view.kind === "artist" ? "art:" + view.id : "",
  );
  const albumTracks = useAsync<Track[]>(
    () => (view.kind === "album" ? navidromeBrowse.tracksForAlbum(view.id) : Promise.resolve([])),
    view.kind === "album" ? "alb:" + view.id : "",
  );
  const search = useAsync<Track[]>(
    () => (view.kind === "search" && view.query.trim() ? navidromeBrowse.search(view.query) : Promise.resolve([])),
    view.kind === "search" ? "srch:" + view.query : "",
  );

  const back = () => {
    if (view.kind === "home") return onBack();
    if (view.kind === "search") setQueryInput("");
    setView(view.parent);
  };
  const title =
    view.kind === "home" ? "Navidrome"
    : view.kind === "albums" ? "All albums"
    : view.kind === "playlists" ? "Playlists"
    : view.kind === "search" ? "Search"
    : view.name;
  const crumb =
    view.kind === "home" ? "Library"
    : view.kind === "search" ? `“${view.query}”`
    : view.kind === "albums" ? ALBUM_SORTS.find((s) => s.id === albumSort)?.label ?? "All"
    : view.kind === "playlists" ? "Server"
    : view.name;

  const isTracksView = view.kind === "album" || view.kind === "playlist" || view.kind === "search";
  const tracks =
    view.kind === "album" ? albumTracks.data ?? []
    : view.kind === "playlist" ? playlistTracks.data ?? []
    : view.kind === "search" ? search.data ?? []
    : [];
  const busy =
    view.kind === "album" ? albumTracks.busy
    : view.kind === "playlist" ? playlistTracks.busy
    : view.kind === "search" ? search.busy
    : false;
  const err =
    view.kind === "home" ? artists.error
    : view.kind === "albums" ? albums.error
    : view.kind === "playlists" ? playlists.error
    : view.kind === "artist" ? artistAlbums.error
    : view.kind === "album" ? albumTracks.error
    : view.kind === "playlist" ? playlistTracks.error
    : search.error;

  return (
    <div className="app source-browser">
      <div className="app-titlebar">
        <button type="button" onClick={back} aria-label="Back in Navidrome">Back</button>
        <h1 className="app-title">{title}</h1>
        <span className="screen-label">{crumb}</span>
      </div>

      {view.kind !== "album" && view.kind !== "playlist" && (
        <input
          type="search"
          value={queryInput}
          placeholder="Search…"
          onChange={(e) => setQueryInput(e.target.value)}
          style={{ width: "100%", minHeight: "var(--tap-min)", padding: "0.5rem 0.8rem", fontFamily: "inherit", fontSize: "var(--fs-md)", color: "var(--text)", background: "var(--bg-sunken)", border: "1px solid var(--border)", borderRadius: "var(--radius)" }}
        />
      )}

      {err ? <div className="status-row is-error" role="alert">ERR: {err}</div> : null}

      {view.kind === "home" && (
        <div className="panel scroll-panel" style={{ padding: "0.4rem" }}>
          <div className="list" style={{ overflowY: "auto", flex: 1 }}>
            <Row label="All albums" onClick={() => setView({ kind: "albums", parent: view })} />
            <Row label="Playlists" onClick={() => setView({ kind: "playlists", parent: view })} />
            {(artists.data ?? []).map((a) => (
              <Row key={a.id} label={a.name} hint={`${a.albumCount} albums`} onClick={() => setView({ kind: "artist", id: a.id, name: a.name, parent: view })} />
            ))}
          </div>
        </div>
      )}

      {view.kind === "albums" && (
        <div className="panel scroll-panel" style={{ padding: "0.4rem", display: "flex", flexDirection: "column", gap: "var(--gap-sm)" }}>
          <div style={{ display: "flex", gap: "var(--gap-sm)", flexWrap: "wrap" }}>
            {ALBUM_SORTS.map((s) => (
              <button
                key={s.id}
                type="button"
                className={albumSort === s.id ? "is-on" : ""}
                aria-pressed={albumSort === s.id}
                onClick={() => setAlbumSort(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <div className="list" style={{ overflowY: "auto", flex: 1 }}>
            {albums.busy ? <Row label="loading albums…" /> : null}
            {(albums.data ?? []).map((al) => (
              <Row key={al.id} label={al.name} hint={al.artist} onClick={() => setView({ kind: "album", id: al.id, name: al.name, parent: view })} />
            ))}
          </div>
        </div>
      )}

      {view.kind === "playlists" && (
        <div className="panel scroll-panel" style={{ padding: "0.4rem" }}>
          <div className="list" style={{ overflowY: "auto", flex: 1 }}>
            {playlists.busy ? <Row label="loading playlists…" /> : null}
            {(playlists.data ?? []).map((pl) => (
              <Row key={pl.id} label={pl.name} onClick={() => setView({ kind: "playlist", id: pl.id, name: pl.name, parent: view })} />
            ))}
            {!playlists.busy && (playlists.data ?? []).length === 0 && !err ? <Row label="no playlists" /> : null}
          </div>
        </div>
      )}

      {view.kind === "artist" && (
        <div className="panel scroll-panel" style={{ padding: "0.4rem" }}>
          <div className="list" style={{ overflowY: "auto", flex: 1 }}>
            {artistAlbums.busy ? <Row label="loading albums…" /> : null}
            {(artistAlbums.data ?? []).map((al) => (
              <Row key={al.id} label={al.name} hint={al.year ? String(al.year) : undefined} onClick={() => setView({ kind: "album", id: al.id, name: al.name, parent: view })} />
            ))}
          </div>
        </div>
      )}

      {isTracksView && (
        <div className="panel scroll-panel" style={{ padding: "0.4rem" }}>
          <div className="list" style={{ overflowY: "auto", flex: 1 }}>
            {busy ? <Row label="loading tracks…" /> : null}
            {tracks.map((t, i) => (
              <div className="row" key={t.path + i} onClick={() => void loadPlaylist(tracks, i)} role="button" tabIndex={0} aria-label={t.title}>
                <span className="marker" aria-hidden>♫</span>
                <span className="title">{t.title}</span>
                <span className="dur">{t.durationSecs ? `${Math.floor(t.durationSecs / 60)}:${String(t.durationSecs % 60).padStart(2, "0")}` : ""}</span>
                <button
                  type="button"
                  className={"save-toggle" + (favorites.tracks.some((x) => x.path === t.path) ? " is-fav" : "")}
                  aria-label="favorite"
                  onClick={(e) => { e.stopPropagation(); favorites.toggle(t); }}
                >
                  ★
                </button>
              </div>
            ))}
            {!busy && tracks.length === 0 && !err ? <Row label="no tracks" /> : null}
          </div>
        </div>
      )}
    </div>
  );
}
