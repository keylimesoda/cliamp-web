package relay

import (
	"net/url"
	"regexp"
	"strings"
)

var hlsAttrURIRe = regexp.MustCompile(`URI="([^"]+)"`)

// RewriteHLSPlaylist rewrites all relative and absolute URLs inside an M3U8
// playlist (variant playlists, media segments, EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA)
// so every subsequent request routes back through the relay's /stream endpoint.
func RewriteHLSPlaylist(body string, baseURL *url.URL, token string, insecure bool) string {
	lines := strings.Split(body, "\n")
	out := make([]string, 0, len(lines))

	rewriteURI := func(raw string) string {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return raw
		}
		ref, err := url.Parse(trimmed)
		if err != nil {
			return raw
		}
		resolved := baseURL.ResolveReference(ref)
		if resolved.Scheme != "http" && resolved.Scheme != "https" {
			return raw
		}
		q := url.Values{}
		if token != "" {
			q.Set("t", token)
		}
		q.Set("u", resolved.String())
		if insecure {
			q.Set("insecure", "1")
		}
		return "/stream?" + q.Encode()
	}

	for _, line := range lines {
		clean := strings.TrimRight(line, "\r")
		trimmed := strings.TrimSpace(clean)
		if trimmed == "" {
			out = append(out, clean)
			continue
		}
		if strings.HasPrefix(trimmed, "#") {
			if strings.Contains(clean, `URI="`) {
				clean = hlsAttrURIRe.ReplaceAllStringFunc(clean, func(match string) string {
					sub := hlsAttrURIRe.FindStringSubmatch(match)
					if len(sub) != 2 {
						return match
					}
					return `URI="` + rewriteURI(sub[1]) + `"`
				})
			}
			out = append(out, clean)
			continue
		}
		out = append(out, rewriteURI(trimmed))
	}

	return strings.Join(out, "\n")
}

// ExtractPlaylistStreamURL parses simple .pls or non-HLS .m3u radio playlists
// and returns the first http(s) stream URL found, or "" if none.
func ExtractPlaylistStreamURL(body string, baseURL *url.URL) string {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return ""
	}
	// Do not misclassify HLS manifests as plain M3U playlists.
	if strings.HasPrefix(trimmed, "#EXTM3U") &&
		(strings.Contains(body, "#EXTINF:") && (strings.Contains(body, "#EXT-X-TARGETDURATION") ||
			strings.Contains(body, "#EXT-X-STREAM-INF") || strings.Contains(body, "#EXT-X-MEDIA-SEQUENCE"))) {
		return ""
	}

	// PLS format: File1=http://...
	if strings.Contains(strings.ToLower(trimmed), "[playlist]") {
		for _, line := range strings.Split(body, "\n") {
			l := strings.TrimSpace(line)
			lower := strings.ToLower(l)
			if strings.HasPrefix(lower, "file") {
				eq := strings.IndexByte(l, '=')
				if eq > 0 {
					cand := strings.TrimSpace(l[eq+1:])
					if resolved := resolveHTTPURL(cand, baseURL); resolved != "" {
						return resolved
					}
				}
			}
		}
		return ""
	}

	// Plain M3U format: first non-comment line that resolves to http(s)
	for _, line := range strings.Split(body, "\n") {
		l := strings.TrimSpace(line)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		if resolved := resolveHTTPURL(l, baseURL); resolved != "" {
			return resolved
		}
	}
	return ""
}

func resolveHTTPURL(raw string, baseURL *url.URL) string {
	ref, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	if baseURL != nil {
		ref = baseURL.ResolveReference(ref)
	}
	scheme := strings.ToLower(ref.Scheme)
	if (scheme == "http" || scheme == "https") && ref.Hostname() != "" {
		return ref.String()
	}
	return ""
}

// IsHLSContentType returns true if the MIME type indicates an HLS playlist.
func IsHLSContentType(ct string) bool {
	ct = normalizeContentType(ct)
	switch ct {
	case "application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl":
		return true
	default:
		return false
	}
}

// IsHLSBody returns true if the body looks like an HLS manifest.
func IsHLSBody(body string) bool {
	trimmed := strings.TrimSpace(body)
	if !strings.HasPrefix(trimmed, "#EXTM3U") {
		return false
	}
	return strings.Contains(body, "#EXT-X-TARGETDURATION") ||
		strings.Contains(body, "#EXT-X-STREAM-INF") ||
		strings.Contains(body, "#EXT-X-MEDIA-SEQUENCE") ||
		strings.Contains(body, "#EXT-X-VERSION")
}

// IsRadioPlaylistType returns true for PLS/M3U playlist files (which may wrap an audio stream).
func IsRadioPlaylistType(ct string, u *url.URL) bool {
	ct = normalizeContentType(ct)
	if ct == "audio/x-scpls" || ct == "application/pls+xml" || ct == "audio/x-mpegurl" || ct == "audio/mpegurl" {
		return true
	}
	if u != nil {
		p := strings.ToLower(u.Path)
		if strings.HasSuffix(p, ".pls") || strings.HasSuffix(p, ".m3u") {
			return true
		}
	}
	return false
}

func normalizeContentType(ct string) string {
	if idx := strings.IndexByte(ct, ';'); idx >= 0 {
		ct = ct[:idx]
	}
	return strings.ToLower(strings.TrimSpace(ct))
}
