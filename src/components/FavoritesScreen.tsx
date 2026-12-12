import { useState } from "react";
import SubscribedShows from "./SubscribedShows";
import ProgressLabel from "./ProgressLabel";
import { useFavoritesStore } from "../store/favorites";
import { useHistoryStore } from "../store/history";
import type { SubscribedShow } from "../store/podcastPrefs";
import { usePlayerStore } from "../store/player";
import type { PodcastShow } from "../providers/podcast";
import type { Track } from "../core/types";

interface FavoritesScreenProps {
  onOpenPodcast: (show: PodcastShow) => void;
}

function kindFor(t: Track): string {
  if (t.provider === "radio" || t.stream || t.live) return "RADIO";
  if (t.provider === "podcast" || t.feed) return "POD";
  return "TRACK";
}

function detailFor(t: Track): string {
  if (t.station) return t.station;
  if (t.artist) return t.artist;
  if (t.album) return t.album;
  return "";
}

export default function FavoritesScreen({ onOpenPodcast }: FavoritesScreenProps) {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const favorites = useFavoritesStore();
  const history = useHistoryStore();
  const [tab, setTab] = useState<"saved" | "recent">("saved");

  const openSubscribedShow = (s: SubscribedShow) => {
    onOpenPodcast({
      collectionId: s.collectionId ?? 0,
      name: s.name,
      feedUrl: s.feedUrl,
      artworkUrl: s.artworkUrl,
    });
  };

  return (
    <div className="app source-browser">
      <div className="app-titlebar">
        <h1 className="app-title">F A V O R I T E S</h1>
        <div className="row-actions">
          <button
            type="button"
            className={tab === "saved" ? "is-on" : ""}
            aria-pressed={tab === "saved"}
            onClick={() => setTab("saved")}
          >
            Saved ({favorites.tracks.length})
          </button>
          <button
            type="button"
            className={tab === "recent" ? "is-on" : ""}
            aria-pressed={tab === "recent"}
            onClick={() => setTab("recent")}
          >
            Recent ({history.entries.length})
          </button>
        </div>
      </div>

      <div className="panel scroll-panel" style={{ padding: "0.4rem" }}>
        {tab === "saved" ? (
          <div className="list">
            <SubscribedShows onOpenShow={openSubscribedShow} />

            <div className="favorites-section-label" style={{ marginTop: "var(--gap)" }}>
              <span className="nf-icon" aria-hidden>{"\uf005"}</span>
              <span>Stations &amp; episodes</span>
            </div>

            {favorites.tracks.length === 0 ? (
              <div className="row" style={{ cursor: "default" }}>
                <span className="marker" aria-hidden>·</span>
                <span className="title dim">no saved stations or episodes yet</span>
              </div>
            ) : (
              favorites.tracks.map((t) => (
                <div
                  className="row"
                  key={t.path}
                  onClick={() => void playTrack(t)}
                  role="button"
                  tabIndex={0}
                  aria-label={t.title}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void playTrack(t);
                    }
                  }}
                >
                  <span className="marker" aria-hidden>{t.stream || t.live ? "♫" : "▸"}</span>
                  <span className="title">
                    {t.title}<ProgressLabel track={t} />
                    {detailFor(t) ? <span className="dim"> — {detailFor(t)}</span> : null}
                  </span>
                  <span className="favorite-kind">{kindFor(t)}</span>
                  <button
                    type="button"
                    className="save-toggle is-fav"
                    aria-label="Remove favorite"
                    onClick={(e) => {
                      e.stopPropagation();
                      favorites.toggle(t);
                    }}
                  >
                    ★
                  </button>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="list">
            {history.entries.length === 0 ? (
              <div className="row" style={{ cursor: "default" }}>
                <span className="marker" aria-hidden>·</span>
                <span className="title dim">nothing played yet</span>
              </div>
            ) : (
              history.entries.map((entry, idx) => (
                <div
                  className="row"
                  key={`${entry.track.path}:${entry.playedAt}:${idx}`}
                  onClick={() => void playTrack(entry.track)}
                  role="button"
                  tabIndex={0}
                  aria-label={entry.track.title}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void playTrack(entry.track);
                    }
                  }}
                >
                  <span className="marker" aria-hidden>{entry.track.stream || entry.track.live ? "♫" : "▸"}</span>
                  <span className="title">
                    {entry.track.title}<ProgressLabel track={entry.track} />
                    {detailFor(entry.track) ? <span className="dim"> — {detailFor(entry.track)}</span> : null}
                  </span>
                  <span className="favorite-kind">{kindFor(entry.track)}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div className="footer">
        <div className="help-row">
          <span><span className="key-pill">tip</span> tap saved or recent audio to play · tap a podcast to open</span>
        </div>
      </div>
    </div>
  );
}
