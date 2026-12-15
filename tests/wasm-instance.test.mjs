import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WasmPluginInstance } from "../src/wasm/instance.ts";

const PLUGINS_DIR = path.resolve(import.meta.dirname, "../public/plugins");

function loadPluginBytes(name) {
  return new Uint8Array(fs.readFileSync(path.join(PLUGINS_DIR, `${name}.wasm`)));
}

function httpRes(obj, binary) {
  const text = JSON.stringify(obj);
  return {
    status: 200,
    headers: { "Content-Type": ["application/json"] },
    body: binary ? Buffer.from(text, "utf8").toString("base64") : text,
  };
}

describe("upstream cliamp ABI 1 Wasm runtime", () => {
  it("runs upstream auto-eq.wasm and applies EQ preset on track.change", async () => {
    const calls = [];
    const inst = await WasmPluginInstance.create(loadPluginBytes("auto-eq"), (method, params) => {
      calls.push({ method, params });
      return true;
    });
    expect(inst.manifest.id).toBe("auto-eq");
    expect(inst.manifest.permissions).toEqual(["control"]);

    inst.invoke("track.change", { title: "Kind of Blue", genre: "Jazz" });
    expect(calls.some((c) => c.method === "player.set_eq_preset" && c.params.name === "Jazz")).toBe(true);
    inst.close();
  });

  it("enforces permissions on upstream status-messages.wasm (zero permissions)", async () => {
    const messages = [];
    const inst = await WasmPluginInstance.create(loadPluginBytes("status-messages"), (method, params) => {
      if (method === "ui.message") messages.push(String(params.text ?? ""));
      return true;
    });
    expect(inst.manifest.permissions).toEqual([]);
    inst.invoke("track.change", { title: "Roygbiv", artist: "Boards of Canada" });
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]).toContain("Roygbiv");
    inst.close();
  });

  it("runs upstream Rust spectrum.wasm (Prism) and returns a 0xff binary cell buffer", async () => {
    const inst = await WasmPluginInstance.create(loadPluginBytes("spectrum"), () => true);
    expect(inst.manifest.id).toBe("spectrum");
    expect(inst.manifest.name).toBe("Prism");
    expect(inst.manifest.visualizer).toBe(true);
    expect(inst.manifest.bands).toBe(64);

    inst.invoke("vis.init", { rows: 10, cols: 40 });
    const bands = Array.from({ length: 64 }, (_, i) => (i % 4 === 0 ? 0.85 : 0.3));
    const frame = inst.render(10, 40, 1, bands);
    expect(frame).not.toBeNull();
    expect(frame.kind).toBe("cells");
    expect(frame.runes.length).toBe(400);
    expect(Array.from(frame.runes).some((r) => r !== 0x20)).toBe(true);
    inst.close();
  });

  it("runs upstream webhook.wasm with real config + http.post JSON body", async () => {
    const posted = [];
    const inst = await WasmPluginInstance.create(loadPluginBytes("webhook"), (method, params) => {
      if (method === "config") return { url: "https://hooks.example.test/track" };
      if (method === "http.post") {
        posted.push(params);
        return { status: 200, body: "ok" };
      }
      return true;
    });
    inst.invoke("track.change", { title: "Track", artist: "Artist", album: "Album" });
    expect(posted.length).toBe(1);
    expect(posted[0].url).toBe("https://hooks.example.test/track");
    inst.close();
  });

  it("runs upstream provider-lyrion.wasm against JSON-RPC fixture (fixing old lyrion.ts contract bugs)", async () => {
    const httpCalls = vi.fn((method, params) => {
      if (method === "config") return { url: "https://lms.example.test" };
      if (method === "credentials.get") return null;
      if (method === "http.post" || method === "http.request") {
        const body = typeof params.body === "string" ? JSON.parse(params.body) : params.json;
        const cmd = body?.params?.[1];
        if (Array.isArray(cmd) && cmd[0] === "artists") {
          return httpRes({ result: { artists_loop: [{ id: 7, artist: "Aphex Twin" }], count: 1 } }, params.binary);
        }
        return httpRes({ result: { count: 0 } }, params.binary);
      }
      return true;
    });

    const inst = await WasmPluginInstance.create(loadPluginBytes("lyrion"), httpCalls);
    expect(inst.manifest.id).toBe("lyrion");
    expect(inst.manifest.provider?.features).toContain("artists");

    const artists = inst.invoke("provider.artists", { view: "lyrion" });
    expect(artists).toEqual([expect.objectContaining({ ID: "7", Name: "Aphex Twin" })]);
    inst.close();
  });

  it("runs upstream provider-audiobookshelf.wasm against native API fixture", async () => {
    const inst = await WasmPluginInstance.create(loadPluginBytes("audiobookshelf"), (method, params) => {
      if (method === "config") return { url: "https://abs.example.test" };
      if (method === "credentials.get") {
        if (params.key === "token") return "abs-test-token";
        return null;
      }
      if (method === "http.get" || method === "http.request") {
        const url = String(params.url ?? "");
        if (url.endsWith("/api/libraries")) {
          return httpRes({ libraries: [{ id: "lib1", name: "Books", mediaType: "book" }] }, params.binary);
        }
        if (url.includes("/api/libraries/lib1/items")) {
          return httpRes({
            results: [{
              id: "item1",
              media: { metadata: { title: "Dune", authorName: "Frank Herbert" }, numAudioFiles: 2, duration: 3600 },
            }],
          }, params.binary);
        }
      }
      return true;
    });

    expect(inst.manifest.id).toBe("audiobookshelf");
    const albums = inst.invoke("provider.albums", {
      view: "audiobookshelf",
      sort: "title",
      offset: 0,
      limit: 50,
    });
    expect(albums[0]).toMatchObject({ ID: "b:item1", Name: "Dune", Artist: "Frank Herbert" });
    inst.close();
  });

  it("renders binary cell frames from upstream Rust skull.wasm (64 bands)", async () => {
    const inst = await WasmPluginInstance.create(loadPluginBytes("skull"), (method) => {
      if (method === "config") return { palette: "neon", rain: "on" };
      if (method === "track.get") return { title: "Dune", artist: "Hans Zimmer" };
      if (method === "time") return Date.now();
      if (method === "theme.get") {
        return { name: "winamp", bg: "#000000", accent: "#00ff88", bright_fg: "#ffffff", fg: "#cccccc", green: "#00ff00", yellow: "#ffff00", red: "#ff0000" };
      }
      return true;
    });
    expect(inst.manifest.id).toBe("skull");
    expect(inst.manifest.visualizer).toBe(true);
    expect(inst.manifest.bands).toBe(64);

    inst.invoke("vis.init", { rows: 16, cols: 60 });
    const bands = Array.from({ length: 64 }, () => 0.75);
    const frame = inst.render(16, 60, 1, bands);
    expect(frame).not.toBeNull();
    expect(frame?.kind).toBe("cells");
    if (frame?.kind === "cells") {
      expect(frame.rows).toBe(16);
      expect(frame.cols).toBe(60);
      expect(frame.runes.length).toBe(16 * 60);
      expect(Array.from(frame.runes).some((r) => r !== 0x20 && r !== 0)).toBe(true);
    }
    inst.invoke("vis.destroy", null);
    inst.close();
  });

  it("loads upstream provider-ibroadcast.wasm and executes command.check", async () => {
    const inst = await WasmPluginInstance.create(loadPluginBytes("ibroadcast"), (method) => {
      if (method === "config") return { client_id: "test-client", bitrate: "original" };
      if (method === "credentials.get") return null;
      return true;
    });
    expect(inst.manifest.id).toBe("ibroadcast");
    expect(inst.invoke("command.check", {})).toBe("ibroadcast");
    inst.close();
  });

  it("renders ANSI SGR text frames from community Rust block-burst.wasm", async () => {
    const inst = await WasmPluginInstance.create(loadPluginBytes("block-burst"), () => true);
    expect(inst.manifest.id).toBe("block-burst");
    expect(inst.manifest.visualizer).toBe(true);

    inst.invoke("vis.init", { rows: 11, cols: 80 });
    const bands = Array.from({ length: 10 }, () => 0.85);
    const frame = inst.render(11, 80, 1, bands);
    expect(frame).not.toBeNull();
    expect(frame?.kind).toBe("text");
    if (frame?.kind === "text") {
      expect(frame.text).toContain("\x1b[");
      expect(frame.text).toContain("■");
      expect(frame.text).toContain("│");
    }
    inst.close();
  });

  it.each([
    { id: "hack-the-gibson", initEvent: "app.start" },
    { id: "jellyfish", initEvent: "app.start" },
    { id: "wormhole", initEvent: null },
    { id: "led-burst", initEvent: null },
    { id: "vu-meter", initEvent: null },
  ])("renders frames cleanly from community Wasm visualizer $id", async ({ id, initEvent }) => {
    const store = new Map();
    const inst = await WasmPluginInstance.create(loadPluginBytes(id), (method, params) => {
      if (method === "config") return {};
      if (method === "time") return Date.now();
      if (method === "player.get") return { state: "playing", position: 10, duration: 180 };
      if (method === "track.get") return { title: "Track", artist: "Artist" };
      if (method === "store.get") return store.get(params.key) ?? null;
      if (method === "store.set") { store.set(params.key, params.value); return true; }
      if (method === "store.clear") { store.clear(); return true; }
      if (method === "keymap.bind" || method === "keymap.unbind") return true;
      return true;
    });
    expect(inst.manifest.id).toBe(id);
    expect(inst.manifest.visualizer).toBe(true);
    if (initEvent) inst.invoke(initEvent, {});
    inst.invoke("vis.init", { rows: 12, cols: 80 });
    const bands = Array.from({ length: inst.manifest.bands || 10 }, (_, i) => (i % 2 === 0 ? 0.8 : 0.4));
    const frame = inst.render(12, 80, 1, bands);
    expect(frame).not.toBeNull();
    if (frame?.kind === "text") {
      expect(frame.text.length).toBeGreaterThan(20);
    } else if (frame?.kind === "cells") {
      expect(frame.runes.length).toBe(12 * 80);
    }
    inst.close();
  });
});
