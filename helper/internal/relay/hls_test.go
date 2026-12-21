package relay

import (
	"net/url"
	"strings"
	"testing"
)

func TestRewriteHLSPlaylist(t *testing.T) {
	base, _ := url.Parse("http://radio.example.com:8000/live/master.m3u8")
	manifest := `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",DEFAULT=YES,URI="audio/eng.m3u8"
#EXT-X-KEY:METHOD=AES-128,URI="keys/key1.bin"
#EXT-X-MAP:URI="init.mp4"
#EXT-X-STREAM-INF:BANDWIDTH=128000
stream/low.m3u8
#EXTINF:6.0,
seg001.ts
http://cdn.example.net/seg002.aac
`

	got := RewriteHLSPlaylist(manifest, base, "secret123", false)
	checks := []string{
		`URI="/stream?t=secret123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive%2Faudio%2Feng.m3u8"`,
		`URI="/stream?t=secret123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive%2Fkeys%2Fkey1.bin"`,
		`URI="/stream?t=secret123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive%2Finit.mp4"`,
		"\n/stream?t=secret123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive%2Fstream%2Flow.m3u8\n",
		"\n/stream?t=secret123&u=http%3A%2F%2Fradio.example.com%3A8000%2Flive%2Fseg001.ts\n",
		"\n/stream?t=secret123&u=http%3A%2F%2Fcdn.example.net%2Fseg002.aac\n",
	}
	for _, want := range checks {
		if !strings.Contains(got, want) {
			t.Errorf("rewritten playlist missing %q\ngot:\n%s", want, got)
		}
	}
}

func TestExtractPlaylistStreamURL(t *testing.T) {
	base, _ := url.Parse("http://radio.example.com/listen.pls")

	pls := "[playlist]\nNumberOfEntries=1\nFile1=http://stream.example.com:8000/live\nTitle1=Test\n"
	if got := ExtractPlaylistStreamURL(pls, base); got != "http://stream.example.com:8000/live" {
		t.Fatalf("PLS extract got %q", got)
	}

	m3u := "#EXTM3U\n#EXTINF:-1,Station\nhttp://stream.example.com:8080/radio.mp3\n"
	if got := ExtractPlaylistStreamURL(m3u, base); got != "http://stream.example.com:8080/radio.mp3" {
		t.Fatalf("M3U extract got %q", got)
	}

	hls := "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg1.ts\n"
	if got := ExtractPlaylistStreamURL(hls, base); got != "" {
		t.Fatalf("HLS should not be extracted as plain M3U, got %q", got)
	}
}
