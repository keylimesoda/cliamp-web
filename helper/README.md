# cliamphelp

Optional, self-hosted HTTP/CORS relay companion for `cliamp-web`.

`cliamp-web` runs 100% browser-local by default over HTTPS, which means browsers block `http://` audio streams (mixed content), Shoutcast v1 (`ICY 200 OK`), non-CORS podcast RSS feeds, and inline ICY `StreamTitle` reads on native `<audio>` streams. Running `cliamphelp` on a small server (or isolated DMZ VM) bridges those gaps while keeping `cliamp-web` open-source and optional.

## Endpoints

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | None | Liveness probe (`{"ok":true}`) |
| `GET /check` | Token | Auth + capability check used by the Settings **Test** button |
| `GET /stream?t=<token>&u=<url>[&icy=1][&insecure=1]` | Token | Zero-buffer audio/radio stream relay with CORS, `Range` pass-through, Shoutcast v1 `ICY 200 OK` fix, `.pls`/`.m3u` unwrapping, and HLS `.m3u8` URL rewriting |
| `GET /meta?t=<token>&u=<url>[&insecure=1]` | Token | Connects briefly with `Icy-MetaData: 1` and returns live JSON `streamTitle`, `station`, `genre`, `bitrate` |
| `GET /fetch?t=<token>&u=<url>` | Token | Bounded relay (24 MB max) for non-CORS/HTTP podcast RSS feeds, playlists, and station/podcast artwork |

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `CLIAMPHELP_LISTEN` | `0.0.0.0:8090` | Listen address |
| `CLIAMPHELP_TOKEN` | *(required)* | Shared secret token (`?t=`, `X-Relay-Token`, or `Authorization: Bearer`) |
| `CLIAMPHELP_ORIGINS` | `https://keylimesoda.github.io,http://localhost:5173,http://127.0.0.1:5173` | Comma-separated CORS allowlist |
| `CLIAMPHELP_MAX_STREAMS` | `16` | Maximum concurrent active `/stream` connections |

## Security Model

- **Token authentication:** Constant-time comparison on `/check`, `/stream`, `/meta`, and `/fetch`. Query token is redacted in Caddy logs (`deploy/Caddyfile.snippet`).
- **SSRF protection:** Custom `DialContext` resolves DNS once, rejects all private/loopback/link-local/CGNAT/reserved IPv4 & IPv6 addresses, dials the validated literal IP (preventing DNS rebinding), blocks privileged & sensitive service ports, and re-validates every redirect and playlist hop.
- **Content guardrails:** Rejects HTML/JS payloads, enforces `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`, caps playlist/fetch body sizes, and rate-limits per client IP.
- **Defense-in-depth:** `deploy/cliamphelp.service` (hardened systemd unit) + `deploy/nftables.conf` (DMZ firewall blocking all RFC 1918 egress).

## Build & Test

```sh
cd helper
go test -v ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o cliamphelp ./cmd/cliamphelp
```
