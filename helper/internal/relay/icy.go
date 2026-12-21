package relay

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

var (
	icyStreamTitleRe = regexp.MustCompile(`(?s)StreamTitle='(.*?)';`)
	iheartTailRe     = regexp.MustCompile(`(?i)\s*-\s*text="[^"]*".*$`)
)

// ICYMetadata holds live station and track metadata probed from an ICY stream.
type ICYMetadata struct {
	StreamTitle string `json:"streamTitle,omitempty"`
	Station     string `json:"station,omitempty"`
	Genre       string `json:"genre,omitempty"`
	Bitrate     int    `json:"bitrate,omitempty"`
	ContentType string `json:"contentType,omitempty"`
	FinalURL    string `json:"finalUrl,omitempty"`
}

// ParseICYStreamTitle extracts and cleans StreamTitle='...'; from an ICY metadata block.
func ParseICYStreamTitle(block []byte) string {
	raw := strings.TrimRight(string(block), "\x00")
	m := icyStreamTitleRe.FindStringSubmatch(raw)
	if len(m) != 2 {
		return ""
	}
	title := strings.TrimSpace(m[1])
	if title == "" {
		return ""
	}
	if strings.Contains(title, `song_spot="`) || strings.Contains(title, `text="`) {
		if cleaned := strings.TrimSpace(iheartTailRe.ReplaceAllString(title, "")); cleaned != "" {
			title = cleaned
		}
	}
	return title
}

// ProbeICYMetadata connects to a live radio stream with Icy-MetaData: 1, reads
// headers and at most one metadata block (following up to 2 .pls/.m3u hops),
// then closes the connection immediately.
func ProbeICYMetadata(ctx context.Context, client *http.Client, targetURL string, allowPrivate bool) (*ICYMetadata, error) {
	current := targetURL
	for hop := 0; hop < 3; hop++ {
		if _, err := ValidateTargetURL(current, allowPrivate); err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, current, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", relayUserAgent)
		req.Header.Set("Icy-MetaData", "1")
		req.Header.Set("Accept", "*/*")

		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("upstream status %d", resp.StatusCode)
		}

		ct := normalizeContentType(resp.Header.Get("Content-Type"))
		if IsRadioPlaylistType(ct, resp.Request.URL) && !IsHLSContentType(ct) {
			data, _ := io.ReadAll(io.LimitReader(resp.Body, 128*1024))
			_ = resp.Body.Close()
			nextURL := ExtractPlaylistStreamURL(string(data), resp.Request.URL)
			if nextURL != "" && nextURL != current {
				current = nextURL
				continue
			}
			return &ICYMetadata{ContentType: ct, FinalURL: resp.Request.URL.String()}, nil
		}

		meta := &ICYMetadata{
			Station:     strings.TrimSpace(resp.Header.Get("icy-name")),
			Genre:       strings.TrimSpace(resp.Header.Get("icy-genre")),
			ContentType: ct,
			FinalURL:    resp.Request.URL.String(),
		}
		if br, err := strconv.Atoi(strings.TrimSpace(resp.Header.Get("icy-br"))); err == nil && br > 0 {
			meta.Bitrate = br
		}

		metaint, err := strconv.Atoi(strings.TrimSpace(resp.Header.Get("icy-metaint")))
		if err != nil || metaint <= 0 || metaint > 512*1024 {
			_ = resp.Body.Close()
			return meta, nil
		}

		// Read one audio interval, then the length byte + metadata block.
		if _, err := io.CopyN(io.Discard, resp.Body, int64(metaint)); err != nil {
			_ = resp.Body.Close()
			return meta, nil
		}
		var lenBuf [1]byte
		if _, err := io.ReadFull(resp.Body, lenBuf[:]); err != nil {
			_ = resp.Body.Close()
			return meta, nil
		}
		metaLen := int(lenBuf[0]) * 16
		if metaLen > 0 {
			block := make([]byte, metaLen)
			if _, err := io.ReadFull(resp.Body, block); err == nil {
				meta.StreamTitle = ParseICYStreamTitle(block)
			}
		}
		_ = resp.Body.Close()
		return meta, nil
	}
	return nil, ErrTooManyRedirs
}
