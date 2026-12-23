package relay

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	relayUserAgent     = "cliamp/3.0"
	maxPlaylistBytes   = 2 * 1024 * 1024
	maxFetchBytes      = 24 * 1024 * 1024
	defaultMaxStreams  = 16
	defaultRatePerMin  = 240
	streamChunkSize    = 16 * 1024
	versionString      = "1.0.0"
)

// Config controls server security, CORS, and resource limits.
type Config struct {
	Token          string
	AllowedOrigins []string
	MaxStreams     int
	AllowPrivate   bool // Only set true in automated tests
	Logger         *log.Logger
}

// Server implements the cliamphelp HTTP/CORS audio, HLS, ICY, feed, and artwork relay.
type Server struct {
	cfg            Config
	streamClient   *http.Client
	insecureClient *http.Client
	fetchClient    *http.Client
	metaClient     *http.Client
	streamSem      chan struct{}
	origins        map[string]struct{}
	wildcardOrigin bool
	limiter        *ipRateLimiter
	mux            *http.ServeMux
	log            *log.Logger
}

func NewServer(cfg Config) *Server {
	if cfg.MaxStreams <= 0 {
		cfg.MaxStreams = defaultMaxStreams
	}
	logger := cfg.Logger
	if logger == nil {
		logger = log.Default()
	}

	origins := make(map[string]struct{}, len(cfg.AllowedOrigins))
	wildcard := false
	for _, o := range cfg.AllowedOrigins {
		o = strings.TrimSpace(strings.TrimRight(o, "/"))
		if o == "" {
			continue
		}
		if o == "*" {
			wildcard = true
			continue
		}
		origins[o] = struct{}{}
	}

	s := &Server{
		cfg:            cfg,
		streamClient:   NewSafeHTTPClient(cfg.AllowPrivate, false, true, 15*time.Second),
		insecureClient: NewSafeHTTPClient(cfg.AllowPrivate, true, true, 15*time.Second),
		fetchClient:    NewSafeHTTPClient(cfg.AllowPrivate, false, false, 20*time.Second),
		metaClient:     NewSafeHTTPClient(cfg.AllowPrivate, false, true, 8*time.Second),
		streamSem:      make(chan struct{}, cfg.MaxStreams),
		origins:        origins,
		wildcardOrigin: wildcard,
		limiter:        newIPRateLimiter(defaultRatePerMin, time.Minute),
		mux:            http.NewServeMux(),
		log:            logger,
	}

	s.mux.HandleFunc("/health", s.handleHealth)
	s.mux.HandleFunc("/check", s.handleCheck)
	s.mux.HandleFunc("/stream", s.handleStream)
	s.mux.HandleFunc("/fetch", s.handleFetch)
	s.mux.HandleFunc("/meta", s.handleMeta)
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.applyCORS(w, r)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")

	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	s.mux.ServeHTTP(w, r)
}

func (s *Server) applyCORS(w http.ResponseWriter, r *http.Request) {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if s.wildcardOrigin {
		w.Header().Set("Access-Control-Allow-Origin", "*")
	} else if origin != "" {
		if _, ok := s.origins[origin]; ok {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
		}
	}
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Range, Icy-MetaData, Authorization, X-Relay-Token, Accept")
	w.Header().Set("Access-Control-Expose-Headers",
		"Content-Type, Content-Length, Content-Range, Accept-Ranges, icy-metaint, icy-name, icy-genre, icy-br, icy-description, icy-url, X-Final-URL")
	w.Header().Set("Access-Control-Max-Age", "86400")
}

func (s *Server) extractToken(r *http.Request) string {
	if t := r.URL.Query().Get("t"); t != "" {
		return t
	}
	if t := r.Header.Get("X-Relay-Token"); t != "" {
		return t
	}
	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	return ""
}

func (s *Server) authorize(w http.ResponseWriter, r *http.Request) bool {
	if s.cfg.Token == "" {
		return true
	}
	got := s.extractToken(r)
	if len(got) != len(s.cfg.Token) ||
		subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) != 1 {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
		return false
	}
	return true
}

func (s *Server) checkRateLimit(w http.ResponseWriter, r *http.Request) bool {
	ip := clientIP(r)
	if !s.limiter.Allow(ip) {
		writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return false
	}
	return true
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"service": "cliamphelp",
		"version": versionString,
	})
}

func (s *Server) handleCheck(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r) {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"service":       "cliamphelp",
		"version":       versionString,
		"authenticated": true,
		"capabilities":  []string{"stream", "hls", "icy", "fetch", "meta"},
	})
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r) || !s.checkRateLimit(w, r) {
		return
	}

	rawURL := r.URL.Query().Get("u")
	target, err := ValidateTargetURL(rawURL, s.cfg.AllowPrivate)
	if err != nil {
		writeJSONError(w, statusForValidationError(err), err.Error())
		return
	}

	select {
	case s.streamSem <- struct{}{}:
		defer func() { <-s.streamSem }()
	default:
		writeJSONError(w, http.StatusServiceUnavailable, "stream capacity reached")
		return
	}

	insecure := r.URL.Query().Get("insecure") == "1"
	wantICY := r.URL.Query().Get("icy") == "1" || r.Header.Get("Icy-MetaData") == "1"
	client := s.streamClient
	if insecure {
		client = s.insecureClient
	}

	// Follow up to 2 nested radio playlist (.pls / plain .m3u) hops transparently.
	currentURL := target.String()
	for hop := 0; hop < 3; hop++ {
		req, err := http.NewRequestWithContext(r.Context(), r.Method, currentURL, nil)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid upstream request")
			return
		}
		req.Header.Set("User-Agent", relayUserAgent)
		req.Header.Set("Accept", "*/*")
		if rng := r.Header.Get("Range"); rng != "" {
			req.Header.Set("Range", rng)
		}
		if wantICY {
			req.Header.Set("Icy-MetaData", "1")
		}

		resp, err := client.Do(req)
		if err != nil {
			if errors.Is(r.Context().Err(), context.Canceled) {
				return
			}
			writeJSONError(w, statusForUpstreamError(err), "upstream unavailable")
			return
		}

		ct := normalizeContentType(resp.Header.Get("Content-Type"))
		finalURL := resp.Request.URL

		// Non-2xx/206 status: forward cleanly if safe.
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			status := resp.StatusCode
			if status < 400 || status >= 600 {
				status = http.StatusBadGateway
			}
			writeJSONError(w, status, "upstream error")
			return
		}

		// Sniff first bytes to detect HLS, PLS/M3U, or accidental HTML pages.
		br := bufio.NewReaderSize(resp.Body, 4096)
		peek, peekErr := br.Peek(512)
		if peekErr != nil && peekErr != io.EOF && !errors.Is(peekErr, bufio.ErrBufferFull) {
			_ = resp.Body.Close()
			if errors.Is(r.Context().Err(), context.Canceled) {
				return
			}
			writeJSONError(w, http.StatusBadGateway, "upstream read error")
			return
		}
		trimmedPeek := strings.TrimSpace(string(peek))
		lowerPeek := strings.ToLower(trimmedPeek)

		// Case 1: HLS playlist -> rewrite segment/variant URLs back through /stream.
		isHLSPath := strings.HasSuffix(strings.ToLower(finalURL.Path), ".m3u8")
		if IsHLSContentType(ct) || isHLSPath || strings.HasPrefix(trimmedPeek, "#EXTM3U") {
			data, err := io.ReadAll(io.LimitReader(br, maxPlaylistBytes+1))
			_ = resp.Body.Close()
			if err != nil {
				writeJSONError(w, http.StatusBadGateway, "failed reading playlist")
				return
			}
			if len(data) > maxPlaylistBytes {
				writeJSONError(w, http.StatusBadGateway, "playlist too large")
				return
			}
			bodyStr := string(data)
			if IsHLSBody(bodyStr) || IsHLSContentType(ct) && strings.HasPrefix(strings.TrimSpace(bodyStr), "#EXTM3U") {
				rewritten := RewriteHLSPlaylist(bodyStr, finalURL, s.extractToken(r), insecure)
				w.Header().Set("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("X-Final-URL", finalURL.String())
				w.WriteHeader(http.StatusOK)
				if r.Method != http.MethodHead {
					_, _ = io.WriteString(w, rewritten)
				}
				return
			}
			// Otherwise it's a plain M3U radio playlist wrapping a stream URL.
			if nextURL := ExtractPlaylistStreamURL(bodyStr, finalURL); nextURL != "" && nextURL != currentURL {
				if _, err := ValidateTargetURL(nextURL, s.cfg.AllowPrivate); err != nil {
					writeJSONError(w, statusForValidationError(err), err.Error())
					return
				}
				currentURL = nextURL
				continue
			}
			writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported playlist content")
			return
		}

		// Case 2: PLS or M3U radio playlist -> unwrap first stream URL.
		if IsRadioPlaylistType(ct, finalURL) || strings.HasPrefix(lowerPeek, "[playlist]") {
			data, err := io.ReadAll(io.LimitReader(br, 256*1024))
			_ = resp.Body.Close()
			if err != nil {
				writeJSONError(w, http.StatusBadGateway, "failed reading playlist")
				return
			}
			if nextURL := ExtractPlaylistStreamURL(string(data), finalURL); nextURL != "" && nextURL != currentURL {
				if _, err := ValidateTargetURL(nextURL, s.cfg.AllowPrivate); err != nil {
					writeJSONError(w, statusForValidationError(err), err.Error())
					return
				}
				currentURL = nextURL
				continue
			}
			writeJSONError(w, http.StatusUnsupportedMediaType, "no stream URL in playlist")
			return
		}

		// Case 3: Reject HTML/JS/CSS masquerading as audio.
		if !isAllowedStreamContentType(ct, lowerPeek) {
			_ = resp.Body.Close()
			writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported media type")
			return
		}

		// Case 4: Stream audio/media with zero buffering.
		copyHeaders(w.Header(), resp.Header, []string{
			"Content-Type",
			"Content-Length",
			"Content-Range",
			"Accept-Ranges",
			"icy-metaint",
			"icy-name",
			"icy-genre",
			"icy-br",
			"icy-description",
			"icy-url",
		})
		switch normalizeContentType(w.Header().Get("Content-Type")) {
		case "audio/aacp", "audio/x-aac":
			// Standardize legacy SHOUTcast AAC MIME types so strict nosniff clients
			// (mobile/embedded browsers) decode ADTS AAC cleanly.
			w.Header().Set("Content-Type", "audio/aac")
		case "":
			w.Header().Set("Content-Type", "audio/mpeg")
		}
		w.Header().Set("X-Final-URL", finalURL.String())
		if resp.ContentLength < 0 {
			w.Header().Set("Cache-Control", "no-store")
		}
		w.WriteHeader(resp.StatusCode)

		if r.Method == http.MethodHead {
			_ = resp.Body.Close()
			return
		}

		streamWithFlush(w, br)
		_ = resp.Body.Close()
		return
	}

	writeJSONError(w, http.StatusBadGateway, "too many playlist hops")
}

func (s *Server) handleFetch(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r) || !s.checkRateLimit(w, r) {
		return
	}

	rawURL := r.URL.Query().Get("u")
	target, err := ValidateTargetURL(rawURL, s.cfg.AllowPrivate)
	if err != nil {
		writeJSONError(w, statusForValidationError(err), err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, r.Method, target.String(), nil)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid upstream request")
		return
	}
	req.Header.Set("User-Agent", relayUserAgent)
	req.Header.Set("Accept", "application/rss+xml, application/atom+xml, application/xml, text/xml, application/json, image/*, */*;q=0.5")

	resp, err := s.fetchClient.Do(req)
	if err != nil {
		if errors.Is(r.Context().Err(), context.Canceled) {
			return
		}
		writeJSONError(w, statusForUpstreamError(err), "upstream unavailable")
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		status := resp.StatusCode
		if status < 400 || status >= 600 {
			status = http.StatusBadGateway
		}
		writeJSONError(w, status, "upstream error")
		return
	}

	ct := normalizeContentType(resp.Header.Get("Content-Type"))
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchBytes+1))
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "upstream read error")
		return
	}
	if len(data) > maxFetchBytes {
		writeJSONError(w, http.StatusBadGateway, "upstream response too large")
		return
	}

	if !isAllowedFetchContentType(ct, data) {
		writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported content type")
		return
	}

	outCT := resp.Header.Get("Content-Type")
	if outCT == "" {
		outCT = http.DetectContentType(data)
	}
	w.Header().Set("Content-Type", outCT)
	w.Header().Set("X-Final-URL", resp.Request.URL.String())
	if strings.HasPrefix(ct, "image/") {
		w.Header().Set("Cache-Control", "public, max-age=3600")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=60")
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r) || !s.checkRateLimit(w, r) {
		return
	}

	rawURL := r.URL.Query().Get("u")
	target, err := ValidateTargetURL(rawURL, s.cfg.AllowPrivate)
	if err != nil {
		writeJSONError(w, statusForValidationError(err), err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()

	client := s.metaClient
	if r.URL.Query().Get("insecure") == "1" {
		client = s.insecureClient
	}

	meta, err := ProbeICYMetadata(ctx, client, target.String(), s.cfg.AllowPrivate)
	if err != nil {
		writeJSONError(w, statusForUpstreamError(err), "metadata unavailable")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, meta)
}

func isAllowedStreamContentType(ct string, lowerPeek string) bool {
	if looksLikeHTML(lowerPeek) {
		return false
	}
	if ct == "" {
		return true
	}
	if strings.HasPrefix(ct, "audio/") {
		return true
	}
	switch ct {
	case "application/ogg",
		"application/octet-stream",
		"application/mp4",
		"video/mp2t",
		"video/mp4",
		"binary/octet-stream":
		return true
	default:
		return false
	}
}

func isAllowedFetchContentType(ct string, data []byte) bool {
	trimmed := strings.TrimSpace(string(bytes.ToLower(data[:min(len(data), 512)])))
	if looksLikeHTML(trimmed) {
		return false
	}
	switch ct {
	case "application/rss+xml",
		"application/atom+xml",
		"application/xml",
		"text/xml",
		"application/json",
		"audio/x-scpls",
		"audio/x-mpegurl",
		"audio/mpegurl",
		"application/vnd.apple.mpegurl",
		"application/x-mpegurl":
		return true
	case "image/jpeg",
		"image/jpg",
		"image/png",
		"image/webp",
		"image/gif",
		"image/avif",
		"image/x-icon",
		"image/vnd.microsoft.icon":
		return true
	case "text/plain", "application/octet-stream", "":
		// Allow plain-text feeds/playlists only if body looks like XML/RSS/M3U/PLS.
		return strings.HasPrefix(trimmed, "<?xml") ||
			strings.HasPrefix(trimmed, "<rss") ||
			strings.HasPrefix(trimmed, "<feed") ||
			strings.HasPrefix(trimmed, "#extm3u") ||
			strings.HasPrefix(trimmed, "[playlist]")
	default:
		return false
	}
}

func looksLikeHTML(lowerPrefix string) bool {
	return strings.HasPrefix(lowerPrefix, "<!doctype html") ||
		strings.HasPrefix(lowerPrefix, "<html") ||
		strings.HasPrefix(lowerPrefix, "<head") ||
		strings.HasPrefix(lowerPrefix, "<script")
}

func streamWithFlush(w http.ResponseWriter, src io.Reader) {
	flusher, canFlush := w.(http.Flusher)
	buf := make([]byte, streamChunkSize)
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
		if readErr != nil {
			return
		}
	}
}

func copyHeaders(dst, src http.Header, keys []string) {
	for _, k := range keys {
		if v := src.Get(k); v != "" {
			dst.Set(k, v)
		}
	}
}

func statusForValidationError(err error) int {
	if errors.Is(err, ErrBlockedIP) || errors.Is(err, ErrBlockedHost) || errors.Is(err, ErrBlockedPort) {
		return http.StatusForbidden
	}
	return http.StatusBadRequest
}

func statusForUpstreamError(err error) int {
	if errors.Is(err, ErrBlockedIP) || errors.Is(err, ErrBlockedHost) || errors.Is(err, ErrBlockedPort) {
		return http.StatusForbidden
	}
	return http.StatusBadGateway
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{"ok": false, "error": message})
}

func clientIP(r *http.Request) string {
	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
		if first, _, ok := strings.Cut(xff, ","); ok {
			return strings.TrimSpace(first)
		}
		return xff
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

type rateBucket struct {
	count int
	reset time.Time
}

type ipRateLimiter struct {
	mu      sync.Mutex
	limit   int
	window  time.Duration
	buckets map[string]*rateBucket
}

func newIPRateLimiter(limit int, window time.Duration) *ipRateLimiter {
	return &ipRateLimiter{
		limit:   limit,
		window:  window,
		buckets: make(map[string]*rateBucket),
	}
}

func (l *ipRateLimiter) Allow(ip string) bool {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.buckets) > 4096 {
		for k, b := range l.buckets {
			if now.After(b.reset) {
				delete(l.buckets, k)
			}
		}
	}

	b, ok := l.buckets[ip]
	if !ok || now.After(b.reset) {
		l.buckets[ip] = &rateBucket{count: 1, reset: now.Add(l.window)}
		return true
	}
	if b.count >= l.limit {
		return false
	}
	b.count++
	return true
}
