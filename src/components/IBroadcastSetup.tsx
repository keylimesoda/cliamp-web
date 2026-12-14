import { useEffect, useRef, useState } from "react";
import type { ServerConfig } from "../store/servers";
import {
  buildIBroadcastServerConfig,
  IBROADCAST_BITRATES,
  pollIBroadcastToken,
  requestIBroadcastDeviceCode,
  syncIBroadcastCredentialsToWasm,
  type IBroadcastDeviceCode,
} from "../providers/ibroadcastAuth";
import { ibroadcastWasm } from "../providers/wasmProvider";

interface IBroadcastSetupProps {
  initial?: ServerConfig;
  onCancel: () => void;
  onConnected: (config: ServerConfig) => void;
}

/** Device-code OAuth setup for upstream `cliamp/provider-ibroadcast`. */
export default function IBroadcastSetup({ initial, onCancel, onConnected }: IBroadcastSetupProps) {
  const [clientId, setClientId] = useState(initial?.user ?? "");
  const [clientSecret, setClientSecret] = useState(initial?.password ?? "");
  const [bitrate, setBitrate] = useState(initial?.bitrate ?? "original");
  const [dc, setDc] = useState<IBroadcastDeviceCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => { abortRef.current?.abort(); }, []);

  const cancelLink = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setDc(null);
    setBusy(false);
  };

  const startLink = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const code = await requestIBroadcastDeviceCode(clientId, ac.signal);
      setDc(code);
      const account = await pollIBroadcastToken(clientId, clientSecret, code, ac.signal);
      const cfg = buildIBroadcastServerConfig(clientId, clientSecret, bitrate, account);
      syncIBroadcastCredentialsToWasm(cfg);
      await ibroadcastWasm.browse.verify(cfg);
      onConnected(cfg);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(e instanceof Error ? e.message : "iBroadcast sign-in failed");
      setDc(null);
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setBusy(false);
    }
  };

  return (
    <div className="app source-browser">
      <div className="app-titlebar">
        <button type="button" onClick={() => { cancelLink(); onCancel(); }} aria-label="Back from iBroadcast setup">
          Back
        </button>
        <h1 className="app-title">Connect to iBroadcast</h1>
      </div>

      <div className="panel panel-accent scroll-panel">
        <div style={{ display: "flex", flex: 1, minHeight: 0, flexDirection: "column", gap: "var(--gap)", padding: "var(--pad)", overflowY: "auto" }}>
          <p className="dim" style={{ fontSize: "var(--fs-xs)", margin: 0 }}>
            Create a device-code app in your iBroadcast developer settings and enter its Client ID below.
            Tokens are stored locally in this device's browser storage and sent directly to iBroadcast.
          </p>

          {dc ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "var(--gap)" }}>
              <div>
                <div className="dim" style={{ fontSize: "var(--fs-xs)" }}>Sign-in code</div>
                <div aria-label="iBroadcast linking code" style={{ fontSize: "1.8rem", fontWeight: 700, letterSpacing: "0.18em", color: "var(--text-accent)" }}>
                  {dc.userCode}
                </div>
              </div>
              <div className="dim" style={{ fontSize: "var(--fs-sm)", wordBreak: "break-all" }}>
                Open on your phone:{" "}
                <a href={dc.verificationUriComplete} target="_blank" rel="noreferrer">
                  {dc.verificationUri}
                </a>
              </div>
              <div role="status" className="dim">Waiting for approval…</div>
              <button type="button" onClick={cancelLink}>Cancel linking</button>
            </div>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); void startLink(); }} style={{ display: "flex", flexDirection: "column", gap: "var(--gap)" }}>
              <input
                type="text"
                aria-label="iBroadcast Client ID"
                required
                disabled={busy}
                placeholder="Client ID"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                style={inputStyle}
              />
              <input
                type="password"
                aria-label="iBroadcast Client Secret"
                disabled={busy}
                placeholder="Client secret (optional)"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                style={inputStyle}
              />
              <label style={{ display: "flex", alignItems: "center", gap: "var(--gap)" }}>
                <span className="dim">Stream quality</span>
                <select
                  aria-label="iBroadcast stream quality"
                  disabled={busy}
                  value={bitrate}
                  onChange={(e) => setBitrate(e.target.value)}
                  style={{ ...inputStyle, width: "auto", flex: 1 }}
                >
                  {IBROADCAST_BITRATES.map((b) => (
                    <option key={b} value={b}>{b === "original" ? "Original" : `${b} kbps`}</option>
                  ))}
                </select>
              </label>
              {error && <div role="alert">{error}</div>}
              <div style={{ display: "flex", gap: "var(--gap)" }}>
                <button type="submit" disabled={busy} className="btn-accent" style={{ flex: 1 }}>
                  {busy ? "Requesting code…" : "Link iBroadcast account"}
                </button>
                <button type="button" disabled={busy} style={{ flex: 1 }} onClick={onCancel}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%",
  minHeight: "var(--tap-min)",
  padding: "0.5rem 0.8rem",
  fontFamily: "inherit",
  fontSize: "var(--fs-md)",
  color: "var(--text)",
  background: "var(--bg-sunken)",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius)",
};
