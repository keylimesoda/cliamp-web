/**
 * Client-side HTTPS reachability filter and `:443` upgrade resolver for
 * Radio Browser stations.
 *
 * Strategy (#2 + #1):
 *   1. Instant deterministic pass/drop:
 *      - Curated overrides (e.g. Flashback FM) and `https://` streams (without
 *        `ssl_error`) pass in 0 ms.
 *      - `http://` bare IP literals and `ssl_error === 1` entries drop in 0 ms.
 *   2. Static pre-probed map (`public/radio-https-map.json`, generated weekly
 *      across the top ~7,000 Radio Browser stations) classifies ~98% of `http://`
 *      hosts as `ok`, `p443` (drop custom port to 443), or `bad` in 0 ms.
 *   3. LocalStorage cache + live bounded `no-cors` TLS probe handles the rare
 *      long-tail cache misses (deduplicated by `host:port`, 2 s timeout, fast
 *      TLS rejections cached 7 d, slow timeouts cached 24 h).
 */
import type { Track } from "../core/types";
import { isRelayActive } from "../core/relay";

export type HttpsHostStatus = "ok" | "p443" | "bad";

export interface StaticRadioHttpsMap {
  version: number;
  generatedAt?: string;
  ok: string[];
  p443: string[];
  bad: string[];
}

interface CacheEntry {
  status: HttpsHostStatus;
  exp: number;
}

const CACHE_KEY = "cliamp-web:radio-https-cache:v1";
const TTL_OK_MS = 7 * 24 * 60 * 60 * 1000;
const TTL_BAD_FAST_MS = 7 * 24 * 60 * 60 * 1000;
const TTL_BAD_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 2000;
const PROBE_TIMEOUT_MS = 2000;
const PROBE_CONCURRENCY = 8;

interface LoadedStaticMap {
  ok: Set<string>;
  p443: Set<string>;
  bad: Set<string>;
}

let staticMap: LoadedStaticMap | null = null;
let staticMapPromise: Promise<LoadedStaticMap> | null = null;
const inFlightProbes = new Map<string, Promise<HttpsHostStatus>>();

export function isBareIpHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "");
  if (!clean) return true;
  if (clean.includes(":")) return true; // IPv6 literal
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(clean);
}

export function hostKeyFromUrl(u: URL): string {
  const host = u.hostname.toLowerCase();
  const port = u.port && u.port !== "80" && u.port !== "443" ? u.port : "";
  return port ? `${host}:${port}` : host;
}

export function upgradeHttpUrl(rawUrl: string, dropCustomPort: boolean): string {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:") return rawUrl;
    u.protocol = "https:";
    if (dropCustomPort) u.port = "";
    return u.href;
  } catch {
    return rawUrl;
  }
}

function emptyStaticMap(): LoadedStaticMap {
  return { ok: new Set(), p443: new Set(), bad: new Set() };
}

function parseStaticMap(raw: unknown): LoadedStaticMap {
  const out = emptyStaticMap();
  if (!raw || typeof raw !== "object") return out;
  const data = raw as Partial<StaticRadioHttpsMap>;
  if (Array.isArray(data.ok)) for (const h of data.ok) if (typeof h === "string") out.ok.add(h.toLowerCase());
  if (Array.isArray(data.p443)) for (const h of data.p443) if (typeof h === "string") out.p443.add(h.toLowerCase());
  if (Array.isArray(data.bad)) for (const h of data.bad) if (typeof h === "string") out.bad.add(h.toLowerCase());
  return out;
}

function getBaseUrl(): string | null {
  if (typeof window === "undefined") return null;
  const base = (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL;
  return typeof base === "string" ? base : "/";
}

export function loadStaticRadioHttpsMap(): Promise<LoadedStaticMap> {
  if (staticMap) return Promise.resolve(staticMap);
  if (staticMapPromise) return staticMapPromise;
  const base = getBaseUrl();
  if (!base || typeof fetch !== "function") {
    staticMap = emptyStaticMap();
    return Promise.resolve(staticMap);
  }
  staticMapPromise = fetch(`${base}radio-https-map.json`, { cache: "default" })
    .then(async (res) => {
      if (!res.ok) return emptyStaticMap();
      const ct = res.headers?.get?.("content-type") ?? "";
      if (ct && !ct.includes("json")) return emptyStaticMap();
      return parseStaticMap(await res.json());
    })
    .catch(() => emptyStaticMap())
    .then((loaded) => {
      staticMap = loaded;
      return loaded;
    });
  return staticMapPromise;
}

function readLocalCache(now = Date.now()): Record<string, CacheEntry> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, CacheEntry>;
    if (!parsed || typeof parsed !== "object") return {};
    const clean: Record<string, CacheEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        (v.status === "ok" || v.status === "p443" || v.status === "bad") &&
        typeof v.exp === "number" &&
        v.exp > now
      ) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeLocalCache(entries: Record<string, CacheEntry>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const keys = Object.keys(entries);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => entries[a].exp - entries[b].exp);
      for (const k of keys.slice(0, keys.length - MAX_CACHE_ENTRIES)) {
        delete entries[k];
      }
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(entries));
  } catch {
    /* ignore storage quota / private mode */
  }
}

function lookupStatic(map: LoadedStaticMap | null, key: string): HttpsHostStatus | null {
  if (!map) return null;
  if (map.ok.has(key)) return "ok";
  if (map.p443.has(key)) return "p443";
  if (map.bad.has(key)) return "bad";
  return null;
}

function lookupKnownStatusSync(key: string): HttpsHostStatus | null {
  const fromStatic = lookupStatic(staticMap, key);
  if (fromStatic) return fromStatic;
  const cached = readLocalCache()[key];
  return cached ? cached.status : null;
}

/**
 * Synchronous upgrade lookup for `radioProvider.resolveSource` (used by saved
 * favorites and persisted sessions so `:443`-rescued stations work even without
 * re-browsing).
 */
export function lookupKnownHttpsUpgrade(rawUrl: string): string | null {
  if (!rawUrl.startsWith("http://")) return null;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!u.hostname || isBareIpHost(u.hostname) || u.username || u.password) return null;
  const status = lookupKnownStatusSync(hostKeyFromUrl(u));
  if (status === "p443") return upgradeHttpUrl(rawUrl, true);
  if (status === "ok") return upgradeHttpUrl(rawUrl, false);
  return null;
}

async function probeNoCors(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ ok: boolean; timedOut: boolean }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    await fetch(url, {
      mode: "no-cors",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal,
    });
    // Headers arrived over valid TLS — abort immediately so no audio body downloads.
    controller.abort();
    return { ok: true, timedOut: false };
  } catch {
    return { ok: false, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

async function probeHost(
  sampleUrl: string,
  hasCustomPort: boolean,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ status: HttpsHostStatus; timedOut: boolean }> {
  const direct = await probeNoCors(upgradeHttpUrl(sampleUrl, false), timeoutMs);
  if (direct.ok) return { status: "ok", timedOut: false };

  if (hasCustomPort) {
    const p443 = await probeNoCors(upgradeHttpUrl(sampleUrl, true), timeoutMs);
    if (p443.ok) return { status: "p443", timedOut: false };
    return { status: "bad", timedOut: direct.timedOut || p443.timedOut };
  }
  return { status: "bad", timedOut: direct.timedOut };
}

function effectiveStationUrl(track: Track): string {
  const resolved = track.providerMeta?.resolvedUrl;
  if (typeof resolved === "string" && /^https?:\/\//i.test(resolved)) return resolved;
  return track.path;
}

function attachHttpsUpgrade(track: Track, httpsUrl: string): Track {
  return {
    ...track,
    providerMeta: {
      ...(track.providerMeta ?? {}),
      httpsUpgradeUrl: httpsUrl,
    },
  };
}

function attachRelayMeta(track: Track, insecure = false): Track {
  return {
    ...track,
    providerMeta: {
      ...(track.providerMeta ?? {}),
      relayRequired: true,
      ...(insecure ? { relayInsecure: true } : {}),
    },
  };
}

/**
 * Filter Radio Browser tracks down to those reachable over valid HTTPS from an
 * HTTPS origin, preserving original order and attaching rescued `:443` URLs.
 * When a user-configured Stream Relay is active, HTTP-only, bare-IP, and
 * broken-TLS stations are preserved and routed through the relay instead of
 * being dropped.
 */
export async function filterHttpsReachableStations(
  tracks: Track[],
  curatedOverrides: ReadonlySet<string> = new Set(),
  options: { timeoutMs?: number } = {},
): Promise<Track[]> {
  if (!tracks.length) return tracks;

  const relayEnabled = isRelayActive();

  // Fast path: if no track needs HTTP evaluation, avoid even loading the static map.
  let needsHttpCheck = false;
  for (const t of tracks) {
    if (curatedOverrides.has(t.path)) continue;
    const eff = effectiveStationUrl(t);
    if (eff.startsWith("http://") || t.providerMeta?.sslError === 1) {
      needsHttpCheck = true;
      break;
    }
  }
  if (!needsHttpCheck) return tracks;

  const map = await loadStaticRadioHttpsMap();
  const cache = readLocalCache();
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;

  type Pending = {
    track: Track;
    eff: string;
    key?: string;
    decision?: "keep" | "drop";
    upgradeUrl?: string;
    relay?: boolean;
    relayInsecure?: boolean;
  };

  const pending: Pending[] = [];
  const toProbe = new Map<string, { sampleUrl: string; hasCustomPort: boolean }>();

  for (const track of tracks) {
    if (curatedOverrides.has(track.path)) {
      pending.push({ track, eff: track.path, decision: "keep" });
      continue;
    }
    if (track.providerMeta?.sslError === 1) {
      if (relayEnabled) {
        pending.push({ track, eff: effectiveStationUrl(track), decision: "keep", relay: true, relayInsecure: true });
      } else {
        pending.push({ track, eff: track.path, decision: "drop" });
      }
      continue;
    }
    const eff = effectiveStationUrl(track);
    if (eff.startsWith("https://")) {
      pending.push({ track, eff, decision: "keep" });
      continue;
    }
    if (!eff.startsWith("http://")) {
      pending.push({ track, eff, decision: "drop" });
      continue;
    }

    let u: URL;
    try {
      u = new URL(eff);
    } catch {
      pending.push({ track, eff, decision: "drop" });
      continue;
    }
    if (!u.hostname || u.username || u.password) {
      pending.push({ track, eff, decision: "drop" });
      continue;
    }
    if (isBareIpHost(u.hostname)) {
      if (relayEnabled) {
        pending.push({ track, eff, decision: "keep", relay: true });
      } else {
        pending.push({ track, eff, decision: "drop" });
      }
      continue;
    }

    const key = hostKeyFromUrl(u);
    const known = lookupStatic(map, key) ?? cache[key]?.status ?? null;
    if (known === "ok") {
      pending.push({ track, eff, key, decision: "keep", upgradeUrl: upgradeHttpUrl(eff, false) });
    } else if (known === "p443") {
      pending.push({ track, eff, key, decision: "keep", upgradeUrl: upgradeHttpUrl(eff, true) });
    } else if (known === "bad") {
      if (relayEnabled) {
        pending.push({ track, eff, key, decision: "keep", relay: true });
      } else {
        pending.push({ track, eff, key, decision: "drop" });
      }
    } else if (relayEnabled) {
      // Relay handles unknown HTTP hosts without delaying browsing with live TLS probes.
      pending.push({ track, eff, key, decision: "keep", relay: true });
    } else {
      pending.push({ track, eff, key });
      if (!toProbe.has(key)) {
        const hasCustomPort = Boolean(u.port && u.port !== "80" && u.port !== "443");
        toProbe.set(key, { sampleUrl: eff, hasCustomPort });
      }
    }
  }

  if (toProbe.size > 0) {
    const entries = [...toProbe.entries()];
    const resolvedStatuses = new Map<string, HttpsHostStatus>();
    let cacheDirty = false;
    let cursor = 0;

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= entries.length) return;
        const [key, info] = entries[idx];
        let promise = inFlightProbes.get(key);
        if (!promise) {
          promise = probeHost(info.sampleUrl, info.hasCustomPort, timeoutMs)
            .then(({ status, timedOut }) => {
              const ttl = status === "bad"
                ? (timedOut ? TTL_BAD_TIMEOUT_MS : TTL_BAD_FAST_MS)
                : TTL_OK_MS;
              cache[key] = { status, exp: Date.now() + ttl };
              cacheDirty = true;
              return status;
            })
            .finally(() => {
              inFlightProbes.delete(key);
            });
          inFlightProbes.set(key, promise);
        }
        resolvedStatuses.set(key, await promise);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(PROBE_CONCURRENCY, entries.length) }, worker),
    );
    if (cacheDirty) writeLocalCache(cache);

    for (const item of pending) {
      if (item.decision) continue;
      const status = item.key ? resolvedStatuses.get(item.key) : "bad";
      if (status === "ok") {
        item.decision = "keep";
        item.upgradeUrl = upgradeHttpUrl(item.eff, false);
      } else if (status === "p443") {
        item.decision = "keep";
        item.upgradeUrl = upgradeHttpUrl(item.eff, true);
      } else {
        item.decision = "drop";
      }
    }
  }

  const out: Track[] = [];
  for (const item of pending) {
    if (item.decision !== "keep") continue;
    if (item.upgradeUrl) out.push(attachHttpsUpgrade(item.track, item.upgradeUrl));
    else if (item.relay) out.push(attachRelayMeta(item.track, item.relayInsecure));
    else out.push(item.track);
  }
  return out;
}

/** Test helpers */
export function setStaticRadioHttpsMapForTests(raw: StaticRadioHttpsMap | null): void {
  staticMap = raw ? parseStaticMap(raw) : null;
  staticMapPromise = null;
}

export function resetRadioHttpsStateForTests(): void {
  staticMap = null;
  staticMapPromise = null;
  inFlightProbes.clear();
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(CACHE_KEY);
  } catch { /* ignore */ }
}
