//go:build js && wasm

// Browser-only resolve overlay: preserves upstream resolve/feed.go,
// resolve/m3u.go, resolve/pls.go, and resolve/remote_entries.go while
// omitting kkdai/youtube (goja) and os/exec yt-dlp paths that cannot run
// inside a static browser sandbox.
package resolve

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/bjarneo/cliamp/internal/httpclient"
	"github.com/bjarneo/cliamp/playlist"
)

const maxPlaylistBytes = 4 << 20

var httpClient = httpclient.NewAPI(15 * time.Second)

// ParseM3UText parses M3U/M3U8 content into remote-safe tracks.
func ParseM3UText(raw string, baseURL string) ([]playlist.Track, error) {
	entries, err := parseM3U(strings.NewReader(raw), baseURL)
	if err != nil {
		return nil, err
	}
	return remoteM3UEntriesToTracks(filterRemoteM3UEntries(entries)), nil
}

// ParsePLSText parses PLS content into remote-safe tracks.
func ParsePLSText(raw string) ([]playlist.Track, error) {
	entries, err := parsePLS(strings.NewReader(raw))
	if err != nil {
		return nil, err
	}
	return remotePLSEntriesToTracks(filterRemotePLSEntries(entries)), nil
}

// RemoteContext resolves an HTTP(S) URL: M3U, PLS, RSS/Atom feed, or direct stream.
func RemoteContext(ctx context.Context, urls []string) ([]playlist.Track, error) {
	var out []playlist.Track
	for _, raw := range urls {
		raw = strings.TrimSpace(raw)
		if !playlist.IsURL(raw) {
			return nil, fmt.Errorf("expected HTTP(S) URL: %s", raw)
		}
		if playlist.IsM3U(raw) {
			tracks, err := fetchM3U(ctx, raw)
			if err != nil {
				return nil, err
			}
			out = append(out, tracks...)
			continue
		}
		if playlist.IsPLS(raw) {
			tracks, err := fetchPLS(ctx, raw)
			if err != nil {
				return nil, err
			}
			out = append(out, tracks...)
			continue
		}
		if playlist.IsFeed(raw) {
			tracks, err := Feed(ctx, raw)
			if err != nil {
				return nil, err
			}
			out = append(out, tracks...)
			continue
		}
		// Try sniffing content type: XML -> RSS feed, M3U/PLS -> playlist, else direct stream.
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
		if err != nil {
			return nil, err
		}
		resp, err := httpClient.Do(req)
		if err != nil {
			// CORS-opaque direct audio URLs fail fetch() but still play in <audio>.
			out = append(out, playlist.Track{Path: raw, Title: raw, Stream: true})
			continue
		}
		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if strings.Contains(ct, "xml") || strings.Contains(ct, "rss") {
			_ = resp.Body.Close()
			tracks, err := Feed(ctx, raw)
			if err != nil {
				return nil, err
			}
			out = append(out, tracks...)
		} else if strings.Contains(ct, "mpegurl") {
			data, err := io.ReadAll(io.LimitReader(resp.Body, maxPlaylistBytes))
			_ = resp.Body.Close()
			if err != nil {
				return nil, err
			}
			tracks, err := ParseM3UText(string(data), raw)
			if err != nil {
				return nil, err
			}
			out = append(out, tracks...)
		} else if strings.Contains(ct, "scpls") {
			data, err := io.ReadAll(io.LimitReader(resp.Body, maxPlaylistBytes))
			_ = resp.Body.Close()
			if err != nil {
				return nil, err
			}
			tracks, err := ParsePLSText(string(data))
			if err != nil {
				return nil, err
			}
			out = append(out, tracks...)
		} else {
			_ = resp.Body.Close()
			out = append(out, playlist.Track{Path: raw, Title: raw, Stream: true})
		}
	}
	return out, nil
}

func fetchM3U(ctx context.Context, rawURL string) ([]playlist.Track, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxPlaylistBytes))
	if err != nil {
		return nil, err
	}
	return ParseM3UText(string(data), rawURL)
}

func fetchPLS(ctx context.Context, rawURL string) ([]playlist.Track, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxPlaylistBytes))
	if err != nil {
		return nil, err
	}
	return ParsePLSText(string(data))
}

// Stubs & helpers shared with resolve/feed.go, resolve/m3u.go & resolve/pls.go.
func isHLSPlaylist(string) bool { return false }

func parseItunesDuration(s string) int {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	parseSec := func(s string) (int, error) {
		f, err := strconv.ParseFloat(s, 64)
		return int(f), err
	}
	parts := strings.Split(s, ":")
	var result int
	switch len(parts) {
	case 1:
		n, err := parseSec(parts[0])
		if err != nil {
			return 0
		}
		result = n
	case 2:
		m, err1 := strconv.Atoi(parts[0])
		sec, err2 := parseSec(parts[1])
		if err1 != nil || err2 != nil {
			return 0
		}
		result = m*60 + sec
	case 3:
		h, err1 := strconv.Atoi(parts[0])
		m, err2 := strconv.Atoi(parts[1])
		sec, err3 := parseSec(parts[2])
		if err1 != nil || err2 != nil || err3 != nil {
			return 0
		}
		result = h*3600 + m*60 + sec
	default:
		return 0
	}
	if result < 0 {
		return 0
	}
	return result
}

var errBrowserUnsupported = errors.New("not supported in browser wasm build")
