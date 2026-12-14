/**
 * Browser-native RFC 8628 Device-Code OAuth helper for iBroadcast, matching
 * upstream `cliamp/provider-ibroadcast` (`auth.go` + `creds.go`).
 *
 * `oauth.ibroadcast.com` and `api.ibroadcast.com` both serve
 * `Access-Control-Allow-Origin: *`, so sign-in runs 100% locally in the
 * browser without blocking a Web Worker thread, then writes the saved account
 * object directly into the `ibroadcast` Wasm plugin's credential store.
 */
import type { ServerConfig } from "../store/servers";
import { wasmHost } from "../wasm/host";

const OAUTH_BASE = "https://oauth.ibroadcast.com";
const OAUTH_SCOPE = "user.library:read";
const GRANT_SHORT = "device_code";
const GRANT_RFC = "urn:ietf:params:oauth:grant-type:device_code";

export const IBROADCAST_BITRATES = ["original", "320", "256", "192", "128"] as const;

export interface IBroadcastDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSecs: number;
  expiresInSecs: number;
}

export interface IBroadcastAccountCreds {
  client_id: string;
  access_token: string;
  refresh_token: string;
  expires_at: string;
  user_id: string;
}

export async function requestIBroadcastDeviceCode(
  clientId: string,
  signal?: AbortSignal,
): Promise<IBroadcastDeviceCode> {
  const id = clientId.trim();
  if (!id) throw new Error("Enter your iBroadcast Client ID");
  const q = new URLSearchParams({ client_id: id, scope: OAUTH_SCOPE });
  const res = await fetch(`${OAUTH_BASE}/device/code?${q.toString()}`, { signal });
  if (!res.ok) throw new Error(`iBroadcast device code failed (HTTP ${res.status}); check Client ID`);
  const data = (await res.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
  };
  if (!data.device_code || !data.user_code) {
    throw new Error("iBroadcast returned an incomplete device code response");
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || "https://oauth.ibroadcast.com/device",
    verificationUriComplete: data.verification_uri_complete || data.verification_uri || "https://oauth.ibroadcast.com/device",
    intervalSecs: Math.max(2, Number(data.interval || 5)),
    expiresInSecs: Math.max(60, Number(data.expires_in || 300)),
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollIBroadcastToken(
  clientId: string,
  clientSecret: string,
  dc: IBroadcastDeviceCode,
  signal?: AbortSignal,
): Promise<IBroadcastAccountCreds> {
  let grant = GRANT_SHORT;
  let intervalMs = dc.intervalSecs * 1000;
  const deadline = Date.now() + dc.expiresInSecs * 1000;

  while (Date.now() < deadline) {
    await sleepAbortable(intervalMs, signal);
    const body = new URLSearchParams({
      grant_type: grant,
      device_code: dc.deviceCode,
      client_id: clientId.trim(),
    });
    if (clientSecret.trim()) body.set("client_secret", clientSecret.trim());
    const res = await fetch(`${OAUTH_BASE}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal,
    });
    const tok = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (tok.error === "authorization_pending") continue;
    if (tok.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (tok.error === "unsupported_grant_type" && grant === GRANT_SHORT) {
      grant = GRANT_RFC;
      intervalMs = 500;
      continue;
    }
    if (tok.error === "expired_token") {
      throw new Error("The iBroadcast sign-in code expired before approval");
    }
    if (tok.error) {
      throw new Error(`iBroadcast sign-in failed: ${tok.error_description || tok.error}`);
    }
    if (!tok.access_token) {
      throw new Error(`iBroadcast token response missing access_token (HTTP ${res.status})`);
    }
    const expiresAt = tok.expires_in && tok.expires_in > 0
      ? new Date(Date.now() + tok.expires_in * 1000).toISOString()
      : "";
    return {
      client_id: clientId.trim(),
      access_token: tok.access_token,
      refresh_token: tok.refresh_token || "",
      expires_at: expiresAt,
      user_id: "",
    };
  }
  throw new Error("The iBroadcast sign-in code expired before approval");
}

export function buildIBroadcastServerConfig(
  clientId: string,
  clientSecret: string,
  bitrate: string,
  account: IBroadcastAccountCreds,
): ServerConfig {
  return {
    url: "https://api.ibroadcast.com",
    user: clientId.trim(),
    password: clientSecret.trim() || undefined,
    token: account.access_token,
    bitrate: bitrate || "original",
    refreshToken: account.refresh_token || undefined,
    expiresAt: account.expires_at || undefined,
  };
}

export function syncIBroadcastCredentialsToWasm(config: ServerConfig): void {
  const clientId = (config.user ?? "").trim();
  const cfg: Record<string, string> = {
    client_id: clientId,
    bitrate: config.bitrate || "original",
  };
  wasmHost.setConfig("ibroadcast", cfg);

  const existing = wasmHost.getCredentials("ibroadcast");
  const creds: Record<string, unknown> = { ...existing };
  if (config.password) creds.client_secret = config.password;
  if (config.token) {
    creds.account = {
      client_id: clientId,
      access_token: config.token,
      refresh_token: config.refreshToken || "",
      expires_at: config.expiresAt || "",
      user_id: "",
    };
  }
  wasmHost.setCredentials("ibroadcast", creds);
}
