import { create } from "zustand";
import {
  clearRelayConfig,
  normalizeRelayUrl,
  readRelayConfig,
  writeRelayConfig,
  type RelayConfig,
} from "../core/relay";

interface RelayState extends RelayConfig {
  save: (url: string, token: string, enabled?: boolean) => void;
  setEnabled: (enabled: boolean) => void;
  clear: () => void;
}

const initial = readRelayConfig();

export const useRelayStore = create<RelayState>()((set, get) => ({
  ...initial,

  save(url, token, enabled = true) {
    const normalized = normalizeRelayUrl(url) ?? url.trim();
    const next: RelayConfig = {
      url: normalized,
      token: token.trim(),
      enabled: enabled && normalizeRelayUrl(normalized) !== null,
    };
    writeRelayConfig(next);
    set(next);
  },

  setEnabled(enabled) {
    const s = get();
    const next: RelayConfig = {
      url: s.url,
      token: s.token,
      enabled: enabled && normalizeRelayUrl(s.url) !== null,
    };
    writeRelayConfig(next);
    set(next);
  },

  clear() {
    clearRelayConfig();
    set({ url: "", token: "", enabled: false });
  },
}));
