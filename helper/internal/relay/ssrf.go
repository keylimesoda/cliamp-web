package relay

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var (
	ErrInvalidURL     = errors.New("invalid target URL")
	ErrBlockedScheme  = errors.New("URL scheme must be http or https")
	ErrBlockedHost    = errors.New("target host is not allowed")
	ErrBlockedPort    = errors.New("target port is not allowed")
	ErrBlockedIP      = errors.New("target IP address is not allowed")
	ErrTooManyRedirs  = errors.New("too many redirects")
)

// blockedPorts contains well-known internal/administrative/database service ports
// that should never be dialed by an audio/feed relay even on public IPs.
var blockedPorts = map[int]struct{}{
	21: {}, 22: {}, 23: {}, 25: {}, 53: {}, 110: {}, 111: {}, 135: {},
	137: {}, 138: {}, 139: {}, 143: {}, 389: {}, 445: {}, 465: {}, 514: {},
	587: {}, 636: {}, 993: {}, 995: {}, 1433: {}, 1521: {}, 2049: {},
	2375: {}, 2376: {}, 3306: {}, 3389: {}, 5432: {}, 5900: {}, 6379: {},
	11211: {}, 27017: {},
}

// ValidateTargetURL checks scheme, userinfo, host, port, and literal IPs.
// When allowPrivate is true (for unit tests against httptest.Server), private IPs
// and loopback ports are permitted.
func ValidateTargetURL(raw string, allowPrivate bool) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 4096 {
		return nil, ErrInvalidURL
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, ErrInvalidURL
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, ErrBlockedScheme
	}
	if u.User != nil {
		return nil, ErrInvalidURL
	}
	host := u.Hostname()
	if host == "" {
		return nil, ErrBlockedHost
	}
	lowerHost := strings.ToLower(host)
	if !allowPrivate && (lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") ||
		strings.HasSuffix(lowerHost, ".local") || strings.HasSuffix(lowerHost, ".internal") ||
		strings.HasSuffix(lowerHost, ".lan")) {
		return nil, ErrBlockedHost
	}

	portStr := u.Port()
	if portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, ErrBlockedPort
		}
		if !allowPrivate {
			if port != 80 && port != 443 && port < 1024 {
				return nil, ErrBlockedPort
			}
			if _, blocked := blockedPorts[port]; blocked {
				return nil, ErrBlockedPort
			}
		}
	}

	if !allowPrivate {
		if addr, err := netip.ParseAddr(host); err == nil {
			if IsBlockedAddr(addr) {
				return nil, ErrBlockedIP
			}
		}
	}

	return u, nil
}

// IsBlockedAddr returns true for loopback, private, link-local, CGNAT,
// multicast, unspecified, documentation, and reserved IP ranges.
func IsBlockedAddr(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return true
	}
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() ||
		addr.IsInterfaceLocalMulticast() {
		return true
	}
	if addr.Is4() {
		b := addr.As4()
		// 0.0.0.0/8 ("this network")
		if b[0] == 0 {
			return true
		}
		// 100.64.0.0/10 (CGNAT / Tailscale)
		if b[0] == 100 && b[1] >= 64 && b[1] <= 127 {
			return true
		}
		// 192.0.0.0/24 (IETF protocol assignments)
		if b[0] == 192 && b[1] == 0 && b[2] == 0 {
			return true
		}
		// 192.0.2.0/24 (TEST-NET-1)
		if b[0] == 192 && b[1] == 0 && b[2] == 2 {
			return true
		}
		// 198.18.0.0/15 (benchmarking)
		if b[0] == 198 && (b[1] == 18 || b[1] == 19) {
			return true
		}
		// 198.51.100.0/24 (TEST-NET-2)
		if b[0] == 198 && b[1] == 51 && b[2] == 100 {
			return true
		}
		// 203.0.113.0/24 (TEST-NET-3)
		if b[0] == 203 && b[1] == 0 && b[2] == 113 {
			return true
		}
		// 240.0.0.0/4 (reserved + broadcast)
		if b[0] >= 240 {
			return true
		}
	}
	if addr.Is6() {
		// 2001:db8::/32 (documentation)
		b := addr.As16()
		if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8 {
			return true
		}
	}
	return false
}

// icyStatusConn wraps a plain TCP net.Conn to transparently rewrite Shoutcast v1
// "ICY 200 OK" status lines into "HTTP/1.0 200 OK" so Go's net/http parser accepts them.
type icyStatusConn struct {
	net.Conn
	br      *bufio.Reader
	checked bool
	prefix  []byte
}

func newICYStatusConn(c net.Conn) net.Conn {
	return &icyStatusConn{Conn: c, br: bufio.NewReaderSize(c, 512)}
}

func (c *icyStatusConn) Read(p []byte) (int, error) {
	if !c.checked {
		c.checked = true
		head, err := c.br.Peek(4)
		if err == nil && bytes.Equal(head, []byte("ICY ")) {
			_, _ = c.br.Discard(4)
			c.prefix = []byte("HTTP/1.0 ")
		}
	}
	if len(c.prefix) > 0 {
		n := copy(p, c.prefix)
		c.prefix = c.prefix[n:]
		return n, nil
	}
	if c.br.Buffered() > 0 {
		return c.br.Read(p)
	}
	return c.Conn.Read(p)
}

// NewSafeHTTPClient builds an http.Client with SSRF-safe DNS resolution & dialing,
// Shoutcast ICY status-line compatibility, and redirect target re-validation.
func NewSafeHTTPClient(allowPrivate bool, insecureTLS bool, disableCompression bool, headerTimeout time.Duration) *http.Client {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}

	safeDial := func(ctx context.Context, network, addr string, wrapICY bool) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		if !allowPrivate {
			portNum, err := strconv.Atoi(port)
			if err != nil || (portNum != 80 && portNum != 443 && portNum < 1024) {
				return nil, ErrBlockedPort
			}
			if _, blocked := blockedPorts[portNum]; blocked {
				return nil, ErrBlockedPort
			}
		}

		// Resolve DNS once, validate every IP, and dial the validated literal IP
		// directly to prevent DNS rebinding.
		var candidates []netip.Addr
		if parsed, err := netip.ParseAddr(host); err == nil {
			if !allowPrivate && IsBlockedAddr(parsed) {
				return nil, ErrBlockedIP
			}
			candidates = append(candidates, parsed.Unmap())
		} else {
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("no IP addresses resolved for %s", host)
			}
			// Prefer IPv4 first (handles IPv6-disabled hosts cleanly without delay).
			var v4, v6 []netip.Addr
			for _, ipAddr := range ips {
				a, ok := netip.AddrFromSlice(ipAddr.IP)
				if !ok {
					continue
				}
				a = a.Unmap()
				if !allowPrivate && IsBlockedAddr(a) {
					return nil, ErrBlockedIP
				}
				if a.Is4() {
					v4 = append(v4, a)
				} else {
					v6 = append(v6, a)
				}
			}
			candidates = append(v4, v6...)
			if len(candidates) == 0 {
				return nil, ErrBlockedIP
			}
		}

		var lastErr error
		for i, ip := range candidates {
			target := net.JoinHostPort(ip.String(), port)
			attemptCtx := ctx
			var cancel context.CancelFunc
			// Fail over quickly past a dead round-robin IP when alternatives remain.
			if len(candidates) > 1 && i < len(candidates)-1 {
				attemptCtx, cancel = context.WithTimeout(ctx, 2500*time.Millisecond)
			}
			conn, err := dialer.DialContext(attemptCtx, network, target)
			if cancel != nil {
				cancel()
			}
			if err == nil {
				if wrapICY {
					return newICYStatusConn(conn), nil
				}
				return conn, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}

	tlsCfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: insecureTLS, //nolint:gosec // only enabled for explicit ssl_error radio streams
	}

	tr := &http.Transport{
		Proxy: nil, // Never follow environment proxy vars
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return safeDial(ctx, network, addr, true)
		},
		DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			rawConn, err := safeDial(ctx, network, addr, false)
			if err != nil {
				return nil, err
			}
			cfg := tlsCfg.Clone()
			cfg.ServerName = host
			tlsConn := tls.Client(rawConn, cfg)
			if err := tlsConn.HandshakeContext(ctx); err != nil {
				_ = rawConn.Close()
				return nil, err
			}
			return tlsConn, nil
		},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          64,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: headerTimeout,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    disableCompression,
	}

	return &http.Client{
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 8 {
				return ErrTooManyRedirs
			}
			if _, err := ValidateTargetURL(req.URL.String(), allowPrivate); err != nil {
				return err
			}
			// Preserve key playback headers across redirects.
			if len(via) > 0 {
				prev := via[0]
				if icy := prev.Header.Get("Icy-MetaData"); icy != "" {
					req.Header.Set("Icy-MetaData", icy)
				}
				if rng := prev.Header.Get("Range"); rng != "" {
					req.Header.Set("Range", rng)
				}
				if ua := prev.Header.Get("User-Agent"); ua != "" {
					req.Header.Set("User-Agent", ua)
				}
			}
			return nil
		},
	}
}

// ReadCloserWithCleanup wraps an io.ReadCloser so extra cleanup runs on Close.
type ReadCloserWithCleanup struct {
	io.ReadCloser
	Cleanup func()
}

func (r *ReadCloserWithCleanup) Close() error {
	err := r.ReadCloser.Close()
	if r.Cleanup != nil {
		r.Cleanup()
	}
	return err
}
