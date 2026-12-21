package relay

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestParseICYStreamTitle(t *testing.T) {
	if got := ParseICYStreamTitle([]byte("StreamTitle='Daft Punk - Digital Love';\x00\x00")); got != "Daft Punk - Digital Love" {
		t.Fatalf("unexpected title: %q", got)
	}
	iheart := []byte(`StreamTitle='Queen - Bohemian Rhapsody - text="ad" song_spot="M"';`)
	if got := ParseICYStreamTitle(iheart); got != "Queen - Bohemian Rhapsody" {
		t.Fatalf("expected cleaned iHeart title, got %q", got)
	}
	if got := ParseICYStreamTitle([]byte("StreamTitle='';")); got != "" {
		t.Fatalf("expected empty title, got %q", got)
	}
}

func TestProbeICYMetadata(t *testing.T) {
	metaStr := "StreamTitle='Boards of Canada - Roygbiv';"
	paddedLen := ((len(metaStr) + 15) / 16) * 16
	metaBlock := make([]byte, paddedLen)
	copy(metaBlock, metaStr)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Icy-MetaData") != "1" {
			t.Errorf("expected Icy-MetaData: 1 header")
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("icy-name", "Ambient Radio")
		w.Header().Set("icy-genre", "Electronic")
		w.Header().Set("icy-br", "192")
		w.Header().Set("icy-metaint", "64")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte{0xaa}, 64))
		_, _ = w.Write([]byte{byte(paddedLen / 16)})
		_, _ = w.Write(metaBlock)
		_, _ = w.Write(bytes.Repeat([]byte{0xbb}, 64))
	}))
	defer upstream.Close()

	client := NewSafeHTTPClient(true, false, true, 5*time.Second)
	meta, err := ProbeICYMetadata(context.Background(), client, upstream.URL, true)
	if err != nil {
		t.Fatalf("ProbeICYMetadata failed: %v", err)
	}
	if meta.StreamTitle != "Boards of Canada - Roygbiv" {
		t.Fatalf("unexpected streamTitle: %q", meta.StreamTitle)
	}
	if meta.Station != "Ambient Radio" || meta.Genre != "Electronic" || meta.Bitrate != 192 {
		t.Fatalf("unexpected metadata: %+v", meta)
	}
}
