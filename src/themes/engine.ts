/**
 * Theme engine — parses the vendored theme TOMLs (each supplies the 7 base
 * colors) and applies them as CSS custom properties on :root. theme.css
 * derives every other token from these 7 via color-mix(), so a theme only
 * ever supplies raw colors.
 */

export interface ThemeColors {
  bg: string;
  accent: string;
  brightFg: string;
  fg: string;
  green: string;
  yellow: string;
  red: string;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const FALLBACK_COLORS: ThemeColors = {
  bg: "#000000",
  accent: "#00ff00",
  brightFg: "#ffffff",
  fg: "#969696",
  green: "#29ce10",
  yellow: "#d6b521",
  red: "#ef3110",
};

/** Strip an inline `# comment` outside quoted strings. */
function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

/** Minimal TOML parser for the flat `key = "value"` theme files. */
export function parseThemeToml(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = stripInlineComment(trimmed.slice(eq + 1));
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function validHex(value: string | undefined, fallback: string): string {
  return value && HEX_COLOR.test(value) ? value : fallback;
}

export function toTheme(parsed: Record<string, string>): ThemeColors {
  return {
    bg: validHex(parsed.bg, FALLBACK_COLORS.bg),
    accent: validHex(parsed.accent, FALLBACK_COLORS.accent),
    brightFg: validHex(parsed.bright_fg, FALLBACK_COLORS.brightFg),
    fg: validHex(parsed.fg, FALLBACK_COLORS.fg),
    green: validHex(parsed.green, FALLBACK_COLORS.green),
    yellow: validHex(parsed.yellow, FALLBACK_COLORS.yellow),
    red: validHex(parsed.red, FALLBACK_COLORS.red),
  };
}

/** Relative luminance of a #RRGGBB color (WCAG 2.1). */
export function hexLuminance(hex: string): number {
  const clean = hex.replace(/^#/, "");
  if (clean.length !== 6) return 0;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

// Eagerly import every vendored .toml as raw text.
const modules = import.meta.glob("./*.toml", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

export const THEMES: Record<string, ThemeColors> = {};
export const THEME_NAMES: string[] = [];
for (const [path, raw] of Object.entries(modules)) {
  const name = path.split("/").pop()!.replace(/\.toml$/, "");
  THEMES[name] = toTheme(parseThemeToml(raw));
  THEME_NAMES.push(name);
}
THEME_NAMES.sort();

/** Apply a theme by name; returns false if the theme is unknown. */
export function applyTheme(name: string): boolean {
  const t = THEMES[name];
  if (!t) return false;
  const el = document.documentElement;
  const root = el.style;
  root.setProperty("--bg", t.bg);
  root.setProperty("--accent", t.accent);
  root.setProperty("--fg-bright", t.brightFg);
  root.setProperty("--fg", t.fg);
  root.setProperty("--green", t.green);
  root.setProperty("--yellow", t.yellow);
  root.setProperty("--red", t.red);
  el.dataset.themeTone = hexLuminance(t.bg) > 0.4 ? "light" : "dark";
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = t.bg;
  return true;
}

export function hasTheme(name: string): boolean {
  return name in THEMES;
}
