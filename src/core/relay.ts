/**
 * Optional self-hosted HTTP/CORS relay client (`cliamphelp`).
 *
 * When unconfigured (default), cliamp-web remains 100% browser-local with zero
 * backend traffic. When the user configures a relay URL + token in Settings,
 * HTTP-only radio streams, Shoutcast v1 / broken-TLS streams, non-CORS podcast
 * RSS feeds, HTTP artwork, and live ICY StreamTitle metadata route through the
 * user's own relay server.
 */

export interface RelayConfig {
  url: string;
  token: string;
  enabled: boolean;
}

export interface ActiveRelay {
  url: string;
  token: string;
}

export interface RelayCheckResult {
  ok: boolean;
  version?: string;
  capabilities?: string[];
  error?: string;
}

export interface RelayIcyMeta {
  streamTitle?: string;
  station?: string;
  genre?: string;
  bitrate?: number;
  contentType?: string;
  finalUrl?: string;
}

const STORAGE_KEY = "cliamp-web:relay:v1";
let memoryConfig: RelayConfig | null = null;

function readEnvDefaultRelay(): RelayConfig {
  const rawUrl = import.meta.env.VITE_DEFAULT_RELAY_URL ?? "";
  const rawToken = import.meta.env.VITE_DEFAULT_RELAY_TOKEN ?? "";
  const url = normalizeRelayUrl(rawUrl);
  if (!url) return { url: "", token: "", enabled: false };
  return { url, token: rawToken.trim(), enabled: true };
}

function hasLocalStorage(): boolean {
  try {
    return typeof localStorage !== "undefined" &&
      typeof localStorage.getItem === "function" &&
      typeof localStorage.setItem === "function";
  } catch {
    return false;
  }
}

/** Validate and normalize a relay base URL (strips trailing slash, rejects credentials). */
export function normalizeRelayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function readRelayConfig(): RelayConfig {
  if (hasLocalStorage()) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<RelayConfig>;
        const url = typeof parsed.url === "string" ? parsed.url : "";
        const token = typeof parsed.token === "string" ? parsed.token : "";
        const enabled = Boolean(parsed.enabled) && normalizeRelayUrl(url) !== null;
        return { url, token, enabled };
      }
      if (memoryConfig === null) return readEnvDefaultRelay();
    } catch {
      /* fall through to in-memory fallback */
    }
  }
  if (memoryConfig) {
    const enabled = Boolean(memoryConfig.enabled) && normalizeRelayUrl(memoryConfig.url) !== null;
    return { url: memoryConfig.url, token: memoryConfig.token, enabled };
  }
  return readEnvDefaultRelay();
}

export function writeRelayConfig(config: RelayConfig): void {
  memoryConfig = { ...config };
  if (hasLocalStorage()) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      /* ignore quota / private mode */
    }
  }
}

export function clearRelayConfig(): void {
  memoryConfig = null;
  if (hasLocalStorage()) {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
}

/** Return the active normalized relay config, or null if disabled/unconfigured. */
export function getActiveRelay(): ActiveRelay | null {
  const cfg = readRelayConfig();
  if (!cfg.enabled) return null;
  const normalized = normalizeRelayUrl(cfg.url);
  if (!normalized) return null;
  return { url: normalized, token: cfg.token.trim() };
}

export function isRelayActive(): boolean {
  return getActiveRelay() !== null;
}

/** True when `rawUrl` already points at the configured relay endpoint. */
export function isRelayedUrl(rawUrl: string): boolean {
  const active = getActiveRelay();
  if (!active) return false;
  return rawUrl.startsWith(`${active.url}/stream?`) ||
    rawUrl.startsWith(`${active.url}/fetch?`) ||
    rawUrl.startsWith(`${active.url}/meta?`);
}

function buildUrl(
  endpoint: "stream" | "fetch" | "meta",
  targetUrl: string,
  extra?: Record<string, string | undefined>,
): string {
  const active = getActiveRelay();
  if (!active || isRelayedUrl(targetUrl)) return targetUrl;
  const params = new URLSearchParams();
  if (active.token) params.set("t", active.token);
  params.set("u", targetUrl);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v) params.set(k, v);
    }
  }
  return `${active.url}/${endpoint}?${params.toString()}`;
}

export function buildRelayStreamUrl(
  targetUrl: string,
  opts: { icy?: boolean; insecure?: boolean } = {},
): string {
  return buildUrl("stream", targetUrl, {
    icy: opts.icy ? "1" : undefined,
    insecure: opts.insecure ? "1" : undefined,
  });
}

export function buildRelayFetchUrl(targetUrl: string): string {
  return buildUrl("fetch", targetUrl);
}

export function buildRelayMetaUrl(
  targetUrl: string,
  opts: { insecure?: boolean } = {},
): string {
  return buildUrl("meta", targetUrl, {
    insecure: opts.insecure ? "1" : undefined,
  });
}

/** Add `icy=1` to an already-relayed `/stream` URL for inline ICY decoding. */
export function withRelayIcyParam(rawUrl: string): string {
  if (!isRelayedUrl(rawUrl)) return rawUrl;
  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has("icy")) u.searchParams.set("icy", "1");
    return u.href;
  } catch {
    return rawUrl;
  }
}

/** Extract the original upstream URL from a relayed URL, or return rawUrl unchanged. */
export function unwrapRelayUrl(rawUrl: string): string {
  if (!isRelayedUrl(rawUrl)) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const inner = u.searchParams.get("u");
    return inner && /^https?:\/\//i.test(inner) ? inner : rawUrl;
  } catch {
    return rawUrl;
  }
}

/** Verify reachability and token auth against `<relay>/check`. */
export async function testRelayConnection(url: string, token: string): Promise<RelayCheckResult> {
  const normalized = normalizeRelayUrl(url);
  if (!normalized) return { ok: false, error: "Enter a valid HTTP or HTTPS relay URL" };
  const headers: Record<string, string> = {};
  const trimmedToken = token.trim();
  if (trimmedToken) headers.Authorization = `Bearer ${trimmedToken}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${normalized}/check`, {
      headers,
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; version?: string; capabilities?: string[]; error?: string }
      | null;
    if (!res.ok) {
      return { ok: false, error: body?.error || `HTTP ${res.status}` };
    }
    if (!body?.ok) {
      return { ok: false, error: body?.error || "Unexpected relay response" };
    }
    return {
      ok: true,
      version: body.version,
      capabilities: Array.isArray(body.capabilities) ? body.capabilities : undefined,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Could not reach relay" };
  } finally {
    clearTimeout(timer);
  }
}

/** Probe live ICY metadata (`StreamTitle`, station info) for a radio stream via `/meta`. */
export async function fetchRelayIcyMeta(
  targetUrl: string,
  opts: { insecure?: boolean; signal?: AbortSignal } = {},
): Promise<RelayIcyMeta | null> {
  const active = getActiveRelay();
  if (!active) return null;
  const upstream = unwrapRelayUrl(targetUrl);
  if (!/^https?:\/\//i.test(upstream)) return null;
  const params = new URLSearchParams({ u: upstream });
  if (opts.insecure) params.set("insecure", "1");
  const headers: Record<string, string> = {};
  if (active.token) headers.Authorization = `Bearer ${active.token}`;
  try {
    const res = await fetch(`${active.url}/meta?${params.toString()}`, {
      headers,
      credentials: "omit",
      cache: "no-store",
      signal: opts.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as RelayIcyMeta;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}
