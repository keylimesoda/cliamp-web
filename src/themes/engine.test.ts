import { describe, expect, it } from "vitest";
import { hexLuminance, parseThemeToml, THEME_NAMES, THEMES, toTheme } from "./engine";

describe("theme engine", () => {
  it("loads all 22 bundled themes with valid hex colors", () => {
    expect(THEME_NAMES.length).toBe(22);
    for (const name of THEME_NAMES) {
      const t = THEMES[name];
      for (const v of Object.values(t)) expect(v).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("strips inline comments and falls back to readable colors instead of #000000", () => {
    const parsed = parseThemeToml('bg = "#101010" # background\naccent = "invalid"\nbright_fg = "#eeeeee"\n');
    const theme = toTheme(parsed);
    expect(theme.bg).toBe("#101010");
    expect(theme.accent).toBe("#00ff00");
    expect(theme.brightFg).toBe("#eeeeee");
    expect(theme.fg).toBe("#969696");
  });

  it("classifies light vs dark backgrounds accurately", () => {
    expect(hexLuminance(THEMES["catppuccin-latte"].bg)).toBeGreaterThan(0.4);
    expect(hexLuminance(THEMES["winamp"].bg)).toBeLessThan(0.1);
  });
});
