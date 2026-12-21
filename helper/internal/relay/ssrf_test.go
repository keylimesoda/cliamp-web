package relay

import (
	"bufio"
	"net"
	"net/http"
	"net/netip"
	"testing"
)

func TestIsBlockedAddr(t *testing.T) {
	blocked := []string{
		"0.0.0.0",
		"127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"172.31.255.254",
		"192.168.183.29",
		"192.168.30.10",
		"169.254.169.254",
		"100.64.0.1",
		"100.100.100.200",
		"192.0.2.1",
		"198.18.0.1",
		"224.0.0.1",
		"240.0.0.1",
		"255.255.255.255",
		"::1",
		"fe80::1",
		"fc00::1",
		"fd12:3456::1",
		"2001:db8::1",
		"::ffff:192.168.183.29",
		"::ffff:127.0.0.1",
	}
	for _, s := range blocked {
		addr := netip.MustParseAddr(s)
		if !IsBlockedAddr(addr) {
			t.Errorf("expected %s to be blocked", s)
		}
	}

	allowed := []string{
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"198.58.98.83",
		"2606:4700:4700::1111",
	}
	for _, s := range allowed {
		addr := netip.MustParseAddr(s)
		if IsBlockedAddr(addr) {
			t.Errorf("expected %s to be allowed", s)
		}
	}
}

func TestValidateTargetURL(t *testing.T) {
	bad := []string{
		"",
		"ftp://example.com/file.mp3",
		"file:///etc/passwd",
		"http://user:pass@example.com/stream",
		"http://localhost:8000/stream",
		"http://nas01.local:4533/stream",
		"http://sylve.lan:8181/",
		"http://192.168.183.29:8181/",
		"http://192.168.30.11:3000/",
		"http://127.0.0.1:8090/health",
		"http://169.254.169.254/latest/meta-data/",
		"http://example.com:22/",
		"http://example.com:25/",
		"http://example.com:3306/",
		"http://example.com:5432/",
		"http://example.com:6379/",
	}
	for _, raw := range bad {
		if _, err := ValidateTargetURL(raw, false); err == nil {
			t.Errorf("expected %q to fail validation", raw)
		}
	}

	good := []string{
		"http://stream.example.com/live.mp3",
		"http://stream.example.com:8000/;",
		"http://198.58.98.83:8040/stream",
		"https://ice1.somafm.com/groovesalad-128-mp3",
		"http://radio.example.org:10500/aac",
	}
	for _, raw := range good {
		if _, err := ValidateTargetURL(raw, false); err != nil {
			t.Errorf("expected %q to pass validation, got %v", raw, err)
		}
	}
}

func TestICYStatusConnRewritesShoutcastV1(t *testing.T) {
	serverConn, clientConn := net.Pipe()
	defer serverConn.Close()
	defer clientConn.Close()

	go func() {
		_, _ = serverConn.Write([]byte("ICY 200 OK\r\nicy-name:Retro FM\r\nicy-metaint:8192\r\nContent-Type:audio/mpeg\r\n\r\nAUDIOBYTES"))
		_ = serverConn.Close()
	}()

	wrapped := newICYStatusConn(clientConn)
	resp, err := http.ReadResponse(bufio.NewReader(wrapped), nil)
	if err != nil {
		t.Fatalf("ReadResponse failed on ICY 200 OK: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		t.Fatalf("expected status 200, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("icy-name"); got != "Retro FM" {
		t.Fatalf("expected icy-name Retro FM, got %q", got)
	}
	if got := resp.Header.Get("icy-metaint"); got != "8192" {
		t.Fatalf("expected icy-metaint 8192, got %q", got)
	}
}
