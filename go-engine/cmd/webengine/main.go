//go:build js && wasm

// Package main compiles upstream bjarneo/cliamp's Go core engine into a
// browser Web Worker Wasm module (cliamp-core.wasm).
//
// Exposes globalThis.__cliampCore(method, paramsJson) -> Promise<replyJson>
// backed directly by upstream's verbatim playlist, lyrics, resolve (RSS/M3U/PLS),
// internal/replaygain, theme, and built-in HTTP provider clients (navidrome,
// plex, jellyfin, emby, radio, podcast).
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"syscall/js"
	"time"

	"github.com/dhowden/tag"

	"github.com/bjarneo/cliamp/external/emby"
	"github.com/bjarneo/cliamp/external/jellyfin"
	"github.com/bjarneo/cliamp/external/navidrome"
	"github.com/bjarneo/cliamp/external/plex"
	"github.com/bjarneo/cliamp/external/podcast"
	"github.com/bjarneo/cliamp/external/radio"
	"github.com/bjarneo/cliamp/internal/embyapi"
	"github.com/bjarneo/cliamp/internal/replaygain"
	"github.com/bjarneo/cliamp/lyrics"
	"github.com/bjarneo/cliamp/playlist"
	"github.com/bjarneo/cliamp/resolve"
	"github.com/bjarneo/cliamp/theme"
)

type rpcReply struct {
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

func main() {
	js.Global().Set("__cliampCore", js.FuncOf(func(_ js.Value, args []js.Value) any {
		method := ""
		paramsRaw := "{}"
		if len(args) >= 1 {
			method = args[0].String()
		}
		if len(args) >= 2 && args[1].Type() == js.TypeString {
			paramsRaw = args[1].String()
		}
		handler := js.FuncOf(func(_ js.Value, pArgs []js.Value) any {
			resolveFn := pArgs[0]
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				res, err := dispatch(ctx, method, json.RawMessage(paramsRaw))
				var out []byte
				if err != nil {
					out, _ = json.Marshal(rpcReply{Error: err.Error()})
				} else {
					out, err = json.Marshal(rpcReply{Result: res})
					if err != nil {
						out, _ = json.Marshal(rpcReply{Error: err.Error()})
					}
				}
				resolveFn.Invoke(string(out))
			}()
			return nil
		})
		return js.Global().Get("Promise").New(handler)
	}))

	// Signal ready for worker boot.
	if onReady := js.Global().Get("__cliampCoreReady"); onReady.Type() == js.TypeFunction {
		onReady.Invoke()
	}
	select {}
}

func dispatch(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}
	switch method {
	case "core.info":
		return map[string]any{
			"engine":    "bjarneo/cliamp-go-wasm",
			"themes":    len(theme.LoadAll()),
			"providers": []string{"radio", "podcast", "navidrome", "plex", "jellyfin", "emby"},
		}, nil

	case "themes.list":
		return theme.LoadAll(), nil

	case "replaygain.analyze":
		return handleReplayGain(raw)

	case "lyrics.lookup":
		return handleLyrics(ctx, raw)

	case "resolve.feed":
		var p struct {
			URL string `json:"url"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return resolve.Feed(ctx, p.URL)

	case "resolve.m3u":
		var p struct {
			Text    string `json:"text"`
			BaseURL string `json:"baseUrl"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return resolve.ParseM3UText(p.Text, p.BaseURL)

	case "resolve.pls":
		var p struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return resolve.ParsePLSText(p.Text)

	case "resolve.url":
		var p struct {
			URL string `json:"url"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return resolve.RemoteContext(ctx, []string{p.URL})

	case "radio.channels":
		ch := radio.NewChannels()
		return ch.Playlists()

	case "radio.channel_tracks":
		var p struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return radio.NewChannels().Tracks(p.ID)

	case "radio.listener_counts":
		return radio.FetchListenerCounts(ctx)

	case "radio.countries":
		return radio.FetchCountries()

	case "radio.states":
		var p struct {
			Country string `json:"country"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return radio.FetchStates(p.Country)

	case "radio.tags":
		return radio.FetchTags()

	case "radio.stations":
		var p struct {
			Country string `json:"country"`
			State   string `json:"state"`
			Tag     string `json:"tag"`
			Name    string `json:"name"`
			Order   string `json:"order"`
			Limit   int    `json:"limit"`
			Offset  int    `json:"offset"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		return radio.Stations(radio.StationQuery{
			CountryCode: p.Country,
			State:       p.State,
			Tag:         p.Tag,
			Name:        p.Name,
			Order:       p.Order,
			Limit:       p.Limit,
			Offset:      p.Offset,
		})

	case "radio.refresh_station":
		var p struct {
			UUID     string `json:"uuid"`
			Name     string `json:"name"`
			Homepage string `json:"homepage"`
			Country  string `json:"country"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		if p.UUID != "" {
			if st, ok, err := radio.StationByUUID(ctx, p.UUID); err == nil && ok {
				return st, nil
			}
		}
		st, ok, err := radio.FindStation(ctx, radio.CatalogStation{
			Name:     p.Name,
			Homepage: p.Homepage,
			Country:  p.Country,
		})
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errors.New("station not found in directory")
		}
		return st, nil

	case "podcast.top", "podcast.search", "podcast.categories", "podcast.category_shows", "podcast.episodes":
		return handlePodcast(ctx, method, raw)

	case "jellyfin.verify", "jellyfin.artists", "jellyfin.artist_albums", "jellyfin.albums", "jellyfin.album_tracks", "jellyfin.search", "jellyfin.stream_url",
		"emby.verify", "emby.artists", "emby.artist_albums", "emby.albums", "emby.album_tracks", "emby.search", "emby.stream_url":
		return handleEmby(ctx, method, raw)

	case "navidrome.verify", "navidrome.artists", "navidrome.artist_albums", "navidrome.albums", "navidrome.album_tracks", "navidrome.playlists", "navidrome.playlist_tracks", "navidrome.search", "navidrome.scrobble":
		return handleNavidrome(ctx, method, raw)

	case "plex.verify", "plex.sections", "plex.albums", "plex.album_tracks", "plex.playlists", "plex.playlist_tracks", "plex.search", "plex.stream_url":
		return handlePlex(ctx, method, raw)

	default:
		return nil, fmt.Errorf("unknown core method %q", method)
	}
}

func handleReplayGain(raw json.RawMessage) (any, error) {
	var p struct {
		Base64 string  `json:"base64"`
		Mode   string  `json:"mode"`
		Preamp float64 `json:"preamp"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(p.Base64)
	if err != nil {
		return nil, err
	}
	meta, err := tag.ReadFrom(bytes.NewReader(data))
	if err != nil {
		return map[string]any{"ok": false, "db": 0.0, "used": ""}, nil
	}
	vals := replaygain.FromTags(meta.Raw())
	mode := p.Mode
	if mode == "" {
		mode = replaygain.ModeTrack
	}
	db, used, ok := vals.GainFrom(mode, p.Preamp)
	return map[string]any{
		"ok":         ok,
		"db":         db,
		"used":       used,
		"trackGain":  vals.TrackGain,
		"trackPeak":  vals.TrackPeak,
		"albumGain":  vals.AlbumGain,
		"albumPeak":  vals.AlbumPeak,
		"hasTrack":   vals.HasTrack,
		"hasAlbum":   vals.HasAlbum,
	}, nil
}

func handleLyrics(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		Embedded string `json:"embedded"`
		Artist   string `json:"artist"`
		Title    string `json:"title"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	lines, err := lyrics.Lookup(ctx, p.Embedded, p.Artist, p.Title)
	if errors.Is(err, lyrics.ErrNotFound) {
		return map[string]any{"found": false, "synced": false, "lines": []any{}}, nil
	}
	if err != nil {
		return nil, err
	}
	synced := false
	out := make([]map[string]any, len(lines))
	for i, l := range lines {
		sec := l.Start.Seconds()
		if sec > 0 {
			synced = true
		}
		out[i] = map[string]any{"time": sec, "text": l.Text}
	}
	return map[string]any{"found": len(out) > 0, "synced": synced, "lines": out}, nil
}

func handlePodcast(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Country string `json:"country"`
		Query   string `json:"query"`
		ID      string `json:"id"`
		Limit   int    `json:"limit"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	prov := podcast.New(p.Country)
	switch method {
	case "podcast.top":
		limit := p.Limit
		if limit <= 0 {
			limit = 100
		}
		if _, err := prov.LoadCatalogPage(0, limit); err != nil {
			return nil, err
		}
		return prov.Playlists()
	case "podcast.search":
		if _, err := prov.SearchCatalog(p.Query); err != nil {
			return nil, err
		}
		return prov.Playlists()
	case "podcast.categories":
		return prov.Artists()
	case "podcast.category_shows":
		return prov.ArtistAlbums(p.ID)
	case "podcast.episodes":
		return prov.AlbumTracksContext(ctx, p.ID)
	}
	return nil, errors.New("unsupported podcast method")
}

type embyParams struct {
	URL      string `json:"url"`
	Token    string `json:"token"`
	UserID   string `json:"userId"`
	User     string `json:"user"`
	Password string `json:"password"`
	ID       string `json:"id"`
	Sort     string `json:"sort"`
	Offset   int    `json:"offset"`
	Limit    int    `json:"limit"`
	Query    string `json:"query"`
}

func newEmbyOrJellyfin(isEmby bool, p embyParams) *embyapi.Client {
	if isEmby {
		return emby.NewClient(p.URL, p.Token, p.UserID, p.User, p.Password)
	}
	return jellyfin.NewClient(p.URL, p.Token, p.UserID, p.User, p.Password)
}

func handleEmby(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p embyParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	isEmby := strings.HasPrefix(method, "emby.")
	op := strings.TrimPrefix(strings.TrimPrefix(method, "emby."), "jellyfin.")
	client := newEmbyOrJellyfin(isEmby, p)

	switch op {
	case "verify":
		if err := client.Ping(); err != nil {
			return nil, err
		}
		uid, err := client.UserID()
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "userId": uid}, nil
	case "artists":
		return client.Artists()
	case "artist_albums":
		return client.ArtistAlbums(p.ID)
	case "albums":
		limit := p.Limit
		if limit <= 0 {
			limit = 100
		}
		sort := p.Sort
		if sort == "" {
			sort = client.DefaultAlbumSort()
		}
		return client.AlbumList(sort, p.Offset, limit)
	case "album_tracks":
		return client.Tracks(p.ID)
	case "search":
		limit := p.Limit
		if limit <= 0 {
			limit = 50
		}
		return client.SearchContext(ctx, p.Query, limit)
	case "stream_url":
		if err := client.Ping(); err != nil {
			return nil, err
		}
		return map[string]any{"url": client.StreamURL(p.ID)}, nil
	}
	return nil, fmt.Errorf("unknown emby op %q", op)
}

func handleNavidrome(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		URL      string `json:"url"`
		User     string `json:"user"`
		Password string `json:"password"`
		ID       string `json:"id"`
		Sort     string `json:"sort"`
		Offset   int    `json:"offset"`
		Limit    int    `json:"limit"`
		Query    string `json:"query"`
		Track    playlist.Track `json:"track"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	client := navidrome.New(p.URL, p.User, p.Password)
	op := strings.TrimPrefix(method, "navidrome.")
	switch op {
	case "verify":
		return map[string]any{"ok": true}, client.ValidateAuthContext(ctx)
	case "artists":
		return client.Artists()
	case "artist_albums":
		return client.ArtistAlbums(p.ID)
	case "albums":
		limit := p.Limit
		if limit <= 0 {
			limit = 100
		}
		sort := p.Sort
		if sort == "" {
			sort = client.DefaultAlbumSort()
		}
		return client.AlbumListContext(ctx, sort, p.Offset, limit)
	case "album_tracks":
		return client.AlbumTracksContext(ctx, p.ID)
	case "playlists":
		return client.Playlists()
	case "playlist_tracks":
		return client.Tracks(p.ID)
	case "search":
		limit := p.Limit
		if limit <= 0 {
			limit = 50
		}
		return client.SearchTracks(ctx, p.Query, limit)
	case "scrobble":
		return map[string]any{"ok": true}, client.ReportScrobble(p.Track, 0, 0, true)
	}
	return nil, fmt.Errorf("unknown navidrome op %q", op)
}

func handlePlex(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		URL       string   `json:"url"`
		Token     string   `json:"token"`
		Libraries []string `json:"libraries"`
		ID        string   `json:"id"`
		Query     string   `json:"query"`
		PartKey   string   `json:"partKey"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if _, err := url.Parse(p.URL); err != nil {
		return nil, err
	}
	client := plex.NewClient(p.URL, p.Token, p.Libraries...)
	op := strings.TrimPrefix(method, "plex.")
	switch op {
	case "verify":
		return map[string]any{"ok": true}, client.Ping()
	case "sections":
		return client.MusicSections()
	case "albums":
		return client.Albums(p.ID)
	case "album_tracks":
		return client.Tracks(p.ID)
	case "playlists":
		return client.Playlists()
	case "playlist_tracks":
		return client.PlaylistTracks(p.ID)
	case "search":
		return client.SearchContext(ctx, p.Query)
	case "stream_url":
		return map[string]any{"url": client.StreamURL(p.PartKey)}, nil
	}
	return nil, fmt.Errorf("unknown plex op %q", op)
}
