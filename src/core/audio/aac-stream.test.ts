import { describe, expect, it } from "vitest";
import { parseIcyStreamTitle } from "./aac-stream";

describe("ICY metadata parser", () => {
  it("extracts StreamTitle and trims null padding", () => {
    const raw = new TextEncoder().encode("StreamTitle='Boards of Canada - Roygbiv';StreamUrl='';\0\0\0");
    expect(parseIcyStreamTitle(raw)).toBe("Boards of Canada - Roygbiv");
  });

  it("cleans iHeartRadio cart-record suffixes", () => {
    const raw = new TextEncoder().encode(
      `StreamTitle='Daft Punk - Digital Love - text="Digital Love" song_spot="M" MediaBaseId="123"';`,
    );
    expect(parseIcyStreamTitle(raw)).toBe("Daft Punk - Digital Love");
  });

  it("returns null for empty or non-title blocks", () => {
    expect(parseIcyStreamTitle(new TextEncoder().encode("StreamTitle='';\0"))).toBeNull();
    expect(parseIcyStreamTitle(new Uint8Array([0, 0, 0]))).toBeNull();
  });
});
