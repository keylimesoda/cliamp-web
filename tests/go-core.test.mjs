import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const WASM_DIR = path.resolve(import.meta.dirname, "../public/wasm");
let invokeCore;

beforeAll(async () => {
  const execCode = fs.readFileSync(path.join(WASM_DIR, "wasm_exec.js"), "utf8");
  vm.runInThisContext(execCode);
  const go = new globalThis.Go();
  const ready = new Promise((resolve) => {
    globalThis.__cliampCoreReady = resolve;
  });
  const wasmBytes = fs.readFileSync(path.join(WASM_DIR, "cliamp-core.wasm"));
  const { instance } = await WebAssembly.instantiate(wasmBytes, go.importObject);
  void go.run(instance);
  await ready;
  invokeCore = async (method, params = {}) => {
    const raw = await globalThis.__cliampCore(method, JSON.stringify(params));
    const parsed = JSON.parse(raw);
    if (parsed.error) throw new Error(parsed.error);
    return parsed.result;
  };
}, 20_000);

afterAll(() => {
  delete globalThis.__cliampCore;
  delete globalThis.__cliampCoreReady;
});

describe("upstream cliamp Go Core Wasm (cliamp-core.wasm)", () => {
  it("reports engine info and loads all 22 upstream embedded themes", async () => {
    const info = await invokeCore("core.info");
    expect(info.engine).toBe("bjarneo/cliamp-go-wasm");
    expect(info.themes).toBe(22);

    const themes = await invokeCore("themes.list");
    expect(themes).toHaveLength(22);
    expect(themes.some((t) => t.Name === "winamp" || t.Name === "Winamp")).toBe(true);
  });

  it("parses M3U and PLS playlists via verbatim upstream resolve package", async () => {
    const m3u = await invokeCore("resolve.m3u", {
      text: '#EXTM3U\n#EXTINF:180,Artist - "Quoted, Song"\nhttps://cdn.example.test/song.mp3\n',
      baseUrl: "https://cdn.example.test/list.m3u",
    });
    expect(m3u).toHaveLength(1);
    expect(m3u[0]).toMatchObject({
      Path: "https://cdn.example.test/song.mp3",
      DurationSecs: 180,
    });

    const pls = await invokeCore("resolve.pls", {
      text: "\uFEFF[playlist]\nFile1=https://radio.example.test/stream\nTitle1=SomaFM Groove Salad\nLength1=-1\nNumberOfEntries=1\n",
    });
    expect(pls).toHaveLength(1);
    expect(pls[0]).toMatchObject({
      Path: "https://radio.example.test/stream",
      Title: "SomaFM Groove Salad",
    });
  });

  it("analyzes ReplayGain 2.0 ID3v2 TXXX tags with clipping protection via internal/replaygain", async () => {
    // Minimal valid ID3v2.3 header with TXXX REPLAYGAIN_TRACK_GAIN = -6.50 dB and REPLAYGAIN_TRACK_PEAK = 0.8
    function txxxFrame(desc, val) {
      const payload = Buffer.concat([Buffer.from([0x00]), Buffer.from(desc, "latin1"), Buffer.from([0x00]), Buffer.from(val, "latin1")]);
      const hdr = Buffer.alloc(10);
      hdr.write("TXXX", 0, "ascii");
      hdr.writeUInt32BE(payload.length, 4);
      return Buffer.concat([hdr, payload]);
    }
    const body = Buffer.concat([
      txxxFrame("REPLAYGAIN_TRACK_GAIN", "-6.50 dB"),
      txxxFrame("REPLAYGAIN_TRACK_PEAK", "0.800000"),
    ]);
    const sz = body.length;
    const syncsafe = Buffer.from([(sz >> 21) & 0x7f, (sz >> 14) & 0x7f, (sz >> 7) & 0x7f, sz & 0x7f]);
    const id3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0]), syncsafe, body]);

    const rg = await invokeCore("replaygain.analyze", {
      base64: id3.toString("base64"),
      mode: "track",
      preamp: 0,
    });
    expect(rg.ok).toBe(true);
    expect(rg.db).toBeCloseTo(-6.5, 2);
    expect(rg.used).toBe("track");
  });
});
