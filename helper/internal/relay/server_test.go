package relay

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func newTestRelay(allowPrivate bool) *Server {
	return NewServer(Config{
		Token:          "test-secret-token",
		AllowedOrigins: []string{"https://keylimesoda.github.io"},
		MaxStreams:     4,
		AllowPrivate:   allowPrivate,
	})
}

func TestAuthAndCORS(t *testing.T) {
	srv := newTestRelay(true)

	// Unauthenticated /health succeeds
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Origin", "https://keylimesoda.github.io")
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/health expected 200, got %d", rec.Code)
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "https://keylimesoda.github.io" {
		t.Fatalf("missing CORS header for allowed origin")
	}

	// Disallowed origin gets no ACAO
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Origin", "https://evil.example")
	srv.ServeHTTP(rec, req)
	if rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unexpected ACAO for disallowed origin: %q", rec.Header().Get("Access-Control-Allow-Origin"))
	}

	// /check rejects wrong token
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/check?t=wrong", nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("/check expected 401, got %d", rec.Code)
	}

	// /check accepts Bearer token
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/check", nil)
	req.Header.Set("Authorization", "Bearer test-secret-token")
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/check with valid bearer expected 200, got %d", rec.Code)
	}
}

func TestStreamAudioPLSAndHLS(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/audio.mp3", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("Accept-Ranges", "bytes")
		if r.Header.Get("Range") == "bytes=0-3" {
			w.Header().Set("Content-Range", "bytes 0-3/8")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte("1234"))
			return
		}
		_, _ = w.Write([]byte("12345678"))
	})
	mux.HandleFunc("/listen.pls", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/x-scpls")
		_, _ = io.WriteString(w, "[playlist]\nFile1=http://"+r.Host+"/audio.mp3\n")
	})
	mux.HandleFunc("/live.m3u8", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		_, _ = io.WriteString(w, "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg01.ts\n")
	})
	mux.HandleFunc("/page.html", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<!doctype html><html><body>not audio</body></html>")
	})
	upstream := httptest.NewServer(mux)
	defer upstream.Close()

	srv := newTestRelay(true)

	// 1. Range pass-through on audio
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/stream?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/audio.mp3"), nil)
	req.Header.Set("Range", "bytes=0-3")
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusPartialContent || rec.Body.String() != "1234" {
		t.Fatalf("range request failed: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 2. PLS unwrapping
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/stream?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/listen.pls"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "12345678" {
		t.Fatalf("PLS unwrap failed: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 3. HLS playlist rewriting
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/stream?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/live.m3u8"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "/stream?t=test-secret-token&u=") {
		t.Fatalf("HLS rewrite failed: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 4. Reject HTML
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/stream?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/page.html"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for HTML, got %d", rec.Code)
	}
}

func TestFetchRSSArtworkAndMeta(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/feed.xml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/rss+xml")
		_, _ = io.WriteString(w, `<?xml version="1.0"?><rss><channel><title>Show</title></channel></rss>`)
	})
	mux.HandleFunc("/art.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a})
	})
	mux.HandleFunc("/icy", func(w http.ResponseWriter, r *http.Request) {
		meta := "StreamTitle='Aphex Twin - Xtal';"
		pad := ((len(meta) + 15) / 16) * 16
		block := make([]byte, pad)
		copy(block, meta)
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("icy-name", "IDM Stream")
		w.Header().Set("icy-metaint", "16")
		_, _ = w.Write(bytes.Repeat([]byte{0}, 16))
		_, _ = w.Write([]byte{byte(pad / 16)})
		_, _ = w.Write(block)
	})
	upstream := httptest.NewServer(mux)
	defer upstream.Close()

	srv := newTestRelay(true)

	// RSS fetch
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/fetch?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/feed.xml"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<title>Show</title>") {
		t.Fatalf("RSS fetch failed: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// Image fetch
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/fetch?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/art.png"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("image fetch failed: code=%d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}

	// ICY /meta
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/meta?t=test-secret-token&u="+url.QueryEscape(upstream.URL+"/icy"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/meta failed: code=%d body=%q", rec.Code, rec.Body.String())
	}
	var got ICYMetadata
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode meta json: %v", err)
	}
	if got.StreamTitle != "Aphex Twin - Xtal" || got.Station != "IDM Stream" {
		t.Fatalf("unexpected /meta response: %+v", got)
	}
}

func TestSSRFBlocksPrivateIPsWhenEnabled(t *testing.T) {
	srv := newTestRelay(false)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/stream?t=test-secret-token&u="+url.QueryEscape("http://192.168.183.29:8181/"), nil)
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for private IP, got %d", rec.Code)
	}
}
