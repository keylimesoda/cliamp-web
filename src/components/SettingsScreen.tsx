import { useState } from "react";
import { usePluginStore } from "../store/plugins";
import { usePlayerStore } from "../store/player";
import { useRelayStore } from "../store/relay";
import { testRelayConnection } from "../core/relay";
import { THEME_NAMES, THEMES } from "../themes/engine";
import type { PluginInfo } from "../wasm/host";

/**
 * Appearance settings and upstream cliamp Wasm plugins.
 * Theme changes apply immediately and persist. Plugin toggles and field
 * configuration persist in localStorage.
 */
export default function SettingsScreen() {
  const theme = usePlayerStore((s) => s.theme);
  const setTheme = usePlayerStore((s) => s.setTheme);
  const replayGainMode = usePlayerStore((s) => s.replayGainMode);
  const setReplayGainMode = usePlayerStore((s) => s.setReplayGainMode);
  const colors = THEMES[theme] ?? THEMES.winamp;
  const plugins = usePluginStore((s) => s.plugins);
  const logs = usePluginStore((s) => s.logs);
  const status = usePluginStore((s) => s.status);
  const toggle = usePluginStore((s) => s.toggle);
  const getConfig = usePluginStore((s) => s.getConfig);
  const setConfig = usePluginStore((s) => s.setConfig);

  const [editing, setEditing] = useState<PluginInfo | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});

  const relay = useRelayStore();
  const [editingRelay, setEditingRelay] = useState(false);
  const [relayUrl, setRelayUrl] = useState(relay.url);
  const [relayToken, setRelayToken] = useState(relay.token);
  const [relayTestStatus, setRelayTestStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [relayTesting, setRelayTesting] = useState(false);

  const openRelayConfig = () => {
    setRelayUrl(relay.url);
    setRelayToken(relay.token);
    setRelayTestStatus(null);
    setEditingRelay(true);
  };

  const saveRelay = () => {
    relay.save(relayUrl, relayToken, true);
    setRelayTestStatus(null);
    setEditingRelay(false);
  };

  const runRelayTest = async () => {
    setRelayTesting(true);
    setRelayTestStatus(null);
    const res = await testRelayConnection(relayUrl, relayToken);
    setRelayTesting(false);
    if (res.ok) {
      const caps = res.capabilities?.length ? ` (${res.capabilities.join(", ")})` : "";
      setRelayTestStatus({ ok: true, text: `Connected · v${res.version ?? "?"}${caps}` });
    } else {
      setRelayTestStatus({ ok: false, text: res.error || "Connection failed" });
    }
  };

  const openConfig = (p: PluginInfo) => {
    setDraft({ ...getConfig(p.id) });
    setEditing(p);
  };

  const saveConfig = () => {
    if (!editing) return;
    setConfig(editing.id, draft);
    setEditing(null);
  };

  return (
    <div className="app">
      <div className="app-titlebar">
        <h1 className="app-title">S E T T I N G S</h1>
        <span className="screen-label">Appearance &amp; Wasm plugins</span>
      </div>

      <section className="panel appearance-settings" aria-labelledby="appearance-heading">
        <div className="theme-picker">
          <div>
            <h2 id="appearance-heading">Appearance</h2>
            <label htmlFor="theme-picker">Theme</label>
          </div>
          <select id="theme-picker" value={theme} onChange={(e) => setTheme(e.target.value)}>
            {THEME_NAMES.map((name) => (
              <option key={name} value={name}>
                {name.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ")}
              </option>
            ))}
          </select>
        </div>
        <div className="theme-picker">
          <label htmlFor="rg-picker">ReplayGain</label>
          <select
            id="rg-picker"
            value={replayGainMode}
            onChange={(e) => setReplayGainMode(e.target.value as "off" | "track" | "album")}
          >
            <option value="off">Off</option>
            <option value="track">Track</option>
            <option value="album">Album</option>
          </select>
        </div>
        <div className="theme-preview" aria-hidden="true" style={{ background: colors.bg, color: colors.brightFg }}>
          <span style={{ color: colors.accent }}>CLIAMP</span>
          <span className="theme-swatches">
            {[colors.accent, colors.brightFg, colors.fg, colors.green, colors.yellow, colors.red].map((color, i) => (
              <span key={i} style={{ background: color }} />
            ))}
          </span>
          <span style={{ color: colors.green }}>♫</span>
        </div>
      </section>

      <section className="panel" aria-labelledby="relay-heading" style={{ padding: "0.45rem 0.6rem", display: "flex", flexDirection: "column", gap: "var(--gap-sm)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--gap-sm)", flexWrap: "wrap" }}>
          <div>
            <h2 id="relay-heading" className="settings-heading" style={{ margin: 0 }}>Stream Relay (cliamphelp)</h2>
            <div className="dim" style={{ fontSize: "var(--fs-sm)" }}>
              {relay.enabled && relay.url
                ? `Active · ${relay.url}`
                : relay.url
                  ? `Paused · ${relay.url}`
                  : "Optional self-hosted relay for HTTP radio, HLS, ICY titles & non-CORS feeds"}
            </div>
          </div>
          <div style={{ display: "flex", gap: "var(--gap-sm)" }}>
            {relay.url ? (
              <button
                type="button"
                aria-pressed={relay.enabled}
                onClick={() => relay.setEnabled(!relay.enabled)}
              >
                {relay.enabled ? "On" : "Off"}
              </button>
            ) : null}
            <button type="button" onClick={() => editingRelay ? setEditingRelay(false) : openRelayConfig()}>
              {editingRelay ? "Close" : "Configure"}
            </button>
          </div>
        </div>
        {editingRelay ? (
          <form
            onSubmit={(e) => { e.preventDefault(); saveRelay(); }}
            style={{ display: "flex", flexDirection: "column", gap: "var(--gap-sm)", paddingTop: "0.25rem" }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: "0.2rem" }}>
              <span>Relay URL</span>
              <input
                type="url"
                placeholder="https://cliamphelp.electriclab.net"
                value={relayUrl}
                onChange={(e) => setRelayUrl(e.target.value)}
                style={{
                  minHeight: "var(--tap-min)",
                  padding: "0.4rem 0.7rem",
                  fontFamily: "var(--font-mono)",
                  fontSize: "var(--fs-md)",
                  color: "var(--text)",
                  background: "var(--bg-sunken)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius)",
                }}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: "0.2rem" }}>
              <span>Relay Token</span>
              <input
                type="password"
                placeholder="Shared secret token"
                value={relayToken}
                onChange={(e) => setRelayToken(e.target.value)}
                style={{
                  minHeight: "var(--tap-min)",
                  padding: "0.4rem 0.7rem",
                  fontFamily: "var(--font-mono)",
                  fontSize: "var(--fs-md)",
                  color: "var(--text)",
                  background: "var(--bg-sunken)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius)",
                }}
              />
            </label>
            {relayTestStatus ? (
              <div
                role="status"
                className={relayTestStatus.ok ? "status-row" : "status-row is-error"}
                style={{ color: relayTestStatus.ok ? "var(--green, var(--accent))" : "var(--error)" }}
              >
                {relayTestStatus.text}
              </div>
            ) : null}
            <div className="row-actions" style={{ display: "flex", gap: "var(--gap-sm)", flexWrap: "wrap" }}>
              <button type="submit" className="btn-accent" disabled={!relayUrl.trim()}>Save &amp; Enable</button>
              <button type="button" disabled={relayTesting || !relayUrl.trim()} onClick={() => void runRelayTest()}>
                {relayTesting ? "Testing…" : "Test"}
              </button>
              {relay.url ? (
                <button
                  type="button"
                  onClick={() => {
                    relay.clear();
                    setRelayUrl("");
                    setRelayToken("");
                    setRelayTestStatus(null);
                    setEditingRelay(false);
                  }}
                >
                  Clear
                </button>
              ) : null}
              <button type="button" onClick={() => setEditingRelay(false)}>Cancel</button>
            </div>
          </form>
        ) : null}
      </section>

      <div className="panel" style={{ padding: "0.4rem", flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: "var(--gap)" }}>
        <h2 className="settings-heading">Plugins</h2>
        {status ? (
          <div className="row" style={{ cursor: "default" }}>
            <span className="marker" aria-hidden>▸</span>
            <span className="title">{status}</span>
          </div>
        ) : null}

        {editing ? (
          <form
            onSubmit={(e) => { e.preventDefault(); saveConfig(); }}
            style={{ display: "flex", flexDirection: "column", gap: "var(--gap)", padding: "var(--pad)" }}
          >
            <div className="screen-label">Configure {editing.name}</div>
            {editing.fields.map((f) => (
              <label key={f.key} style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
                <span>{f.label}</span>
                <input
                  type={f.secret ? "password" : "text"}
                  value={draft[f.key] ?? ""}
                  onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                  style={{
                    minHeight: "var(--tap-min)",
                    padding: "0.4rem 0.7rem",
                    fontFamily: "var(--font-mono)",
                    fontSize: "var(--fs-md)",
                    color: "var(--text)",
                    background: "var(--bg-sunken)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius)",
                  }}
                />
              </label>
            ))}
            <div className="row-actions">
              <button type="submit" className="btn-accent">Save</button>
              <button type="button" onClick={() => setEditing(null)}>Cancel</button>
            </div>
          </form>
        ) : (
          <div className="list" style={{ overflowY: "auto", flex: 1, minHeight: 0 }}>
            {plugins.length === 0 ? (
              <div className="row" style={{ cursor: "default" }}>
                <span className="marker" aria-hidden>·</span>
                <span className="title dim">no plugins loaded</span>
              </div>
            ) : (
              plugins.map((p) => (
                <div key={p.id} style={{ display: "flex", gap: "var(--gap-sm)", alignItems: "stretch" }}>
                  <button
                    type="button"
                    className={`plugin-row ${p.enabled ? "is-enabled" : ""}`}
                    style={{ flex: 1 }}
                    aria-pressed={p.enabled}
                    onClick={() => toggle(p.id)}
                  >
                    <span className="plugin-marker" aria-hidden>
                      {p.enabled ? "●" : "○"}
                    </span>
                    <span className="plugin-copy">
                      <span className="plugin-name">{p.id === p.name ? p.name : `${p.name} (${p.id})`}</span>
                      {p.description ? (
                        <span className="plugin-description">{p.description}</span>
                      ) : null}
                      {p.error ? (
                        <span className="plugin-description" style={{ color: "var(--error)" }}>{p.error}</span>
                      ) : null}
                    </span>
                    <span className="plugin-state">
                      {p.enabled ? "ENABLED" : "DISABLED"}
                    </span>
                  </button>
                  {p.fields.length > 0 ? (
                    <button type="button" aria-label={`Configure ${p.name}`} onClick={() => openConfig(p)}>
                      Config
                    </button>
                  ) : null}
                </div>
              ))
            )}
          </div>
        )}

        <div className="panel" style={{ padding: "0.4rem", maxHeight: "34%", overflowY: "auto" }}>
          <div className="screen-label" style={{ marginBottom: "0.2rem" }}>Log</div>
          {logs.length === 0 ? (
            <div className="dim" style={{ fontFamily: "var(--font-mono)" }}>— no log output —</div>
          ) : (
            logs.map((line, i) => (
              <div key={i} className="dim" style={{ fontFamily: "inherit", whiteSpace: "pre-wrap" }}>
                {line}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
