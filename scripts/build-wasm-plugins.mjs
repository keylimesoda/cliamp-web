#!/usr/bin/env node
/**
 * Build and pack upstream cliamp ABI 1 Wasm plugins & providers into public/plugins/.
 *
 * Sources (all from pinned third_party/ submodules):
 * - Go wasip1 hook plugins: auto-eq, now-playing, status-messages, webhook
 * - Rust wasm32-unknown-unknown visualizer: spectrum (Prism)
 * - Pre-packed upstream & community Wasm plugins/providers:
 *   skull, block-burst, hack-the-gibson, jellyfish, wormhole, led-burst, vu-meter,
 *   audiobookshelf, lyrion, ibroadcast
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLIAMP = path.join(ROOT, "third_party", "cliamp");
const OUT_DIR = path.join(ROOT, "public", "plugins");
const VERIFY_ONLY = process.argv.includes("--verify");

function encodeUvarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function appendCustomSection(wasmBuf, name, payloadBuf) {
  const nameBuf = Buffer.from(name, "utf8");
  const content = Buffer.concat([encodeUvarint(nameBuf.length), nameBuf, payloadBuf]);
  return Buffer.concat([wasmBuf, Buffer.from([0]), encodeUvarint(content.length), content]);
}

function packPlugin(rawWasm, manifestPath, setupPath) {
  const manifest = fs.readFileSync(manifestPath);
  let out = appendCustomSection(rawWasm, "cliamp", manifest);
  if (setupPath && fs.existsSync(setupPath)) {
    out = appendCustomSection(out, "cliamp.setup", fs.readFileSync(setupPath));
  }
  return out;
}

function readManifestFromWasm(buf) {
  const mod = new WebAssembly.Module(buf);
  const sections = WebAssembly.Module.customSections(mod, "cliamp");
  if (sections.length !== 1) throw new Error(`expected 1 cliamp section, found ${sections.length}`);
  const manifest = JSON.parse(Buffer.from(sections[0]).toString("utf8"));
  const setupSections = WebAssembly.Module.customSections(mod, "cliamp.setup");
  const setup = setupSections.length === 1 ? JSON.parse(Buffer.from(setupSections[0]).toString("utf8")) : undefined;
  return { manifest, setup };
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const GO_PLUGINS = ["auto-eq", "now-playing", "status-messages", "webhook"];
const PREPACKED_WASMS = [
  { id: "skull", file: path.join(ROOT, "third_party", "cliamp-plugin-skull", "skull.wasm") },
  { id: "block-burst", file: path.join(ROOT, "third_party", "cliamp-plugin-block-burst", "block-burst.wasm") },
  { id: "hack-the-gibson", file: path.join(ROOT, "third_party", "cliamp-plugin-hack-the-gibson", "hack-the-gibson.wasm") },
  { id: "jellyfish", file: path.join(ROOT, "third_party", "cliamp-plugin-jellyfish", "jellyfish.wasm") },
  { id: "wormhole", file: path.join(ROOT, "third_party", "cliamp-plugin-wormhole", "wormhole.wasm") },
  { id: "led-burst", file: path.join(ROOT, "third_party", "cliamp-plugin-led-burst", "led-burst.wasm") },
  { id: "vu-meter", file: path.join(ROOT, "third_party", "cliamp-plugin-vu-meter", "vu-meter.wasm") },
  { id: "audiobookshelf", file: path.join(ROOT, "third_party", "provider-audiobookshelf", "audiobookshelf.wasm") },
  { id: "lyrion", file: path.join(ROOT, "third_party", "provider-lyrion", "lyrion.wasm") },
  { id: "ibroadcast", file: path.join(ROOT, "third_party", "provider-ibroadcast", "ibroadcast.wasm") },
];

fs.mkdirSync(OUT_DIR, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cliamp-wasm-plugins-"));
const index = [];

try {
  if (!VERIFY_ONLY) {
    for (const id of GO_PLUGINS) {
      const srcDir = path.join(CLIAMP, "plugins", id);
      const rawOut = path.join(tmpDir, `${id}.raw.wasm`);
      execFileSync(
        "go",
        ["build", "-buildmode=c-shared", "-buildvcs=false", "-trimpath", "-ldflags=-s -w", "-o", rawOut, `./plugins/${id}`],
        {
          cwd: CLIAMP,
          env: { ...process.env, GOOS: "wasip1", GOARCH: "wasm", CGO_ENABLED: "0" },
          stdio: "inherit",
        },
      );
      const packed = packPlugin(
        fs.readFileSync(rawOut),
        path.join(srcDir, "plugin.json"),
        path.join(srcDir, "setup.json"),
      );
      fs.writeFileSync(path.join(OUT_DIR, `${id}.wasm`), packed);
    }

    // Build Rust Prism visualizer plugin (wasm32-unknown-unknown, zero WASI imports).
    const spectrumDir = path.join(CLIAMP, "plugins", "spectrum");
    const cargoTarget = path.join(tmpDir, "rust-target");
    execFileSync(
      "cargo",
      ["build", "--manifest-path", path.join(spectrumDir, "Cargo.toml"), "--lib", "--release", "--target", "wasm32-unknown-unknown", "--target-dir", cargoTarget],
      { stdio: "inherit" },
    );
    const rawRust = fs.readFileSync(path.join(cargoTarget, "wasm32-unknown-unknown", "release", "spectrum.wasm"));
    const packedRust = packPlugin(rawRust, path.join(spectrumDir, "plugin.json"), path.join(spectrumDir, "setup.json"));
    fs.writeFileSync(path.join(OUT_DIR, "spectrum.wasm"), packedRust);

    // Copy pre-packed upstream Wasm plugins & providers.
    for (const p of PREPACKED_WASMS) {
      fs.copyFileSync(p.file, path.join(OUT_DIR, `${p.id}.wasm`));
    }
  }

  // Validate every packed module and emit public/plugins/index.json.
  const allIds = [...GO_PLUGINS, "spectrum", ...PREPACKED_WASMS.map((p) => p.id)];
  for (const id of allIds) {
    const filePath = path.join(OUT_DIR, `${id}.wasm`);
    const buf = fs.readFileSync(filePath);
    const { manifest, setup } = readManifestFromWasm(buf);
    if (manifest.abi !== 1 || manifest.id !== id) {
      throw new Error(`manifest mismatch for ${id}: abi=${manifest.abi} id=${manifest.id}`);
    }
    index.push({
      id,
      file: `plugins/${id}.wasm`,
      size: buf.length,
      sha256: sha256(buf),
      manifest,
      ...(setup ? { setup } : {}),
    });
    console.log(`  ok  ${id.padEnd(16)} ${(buf.length / 1024).toFixed(1).padStart(7)} KiB  abi=${manifest.abi}  perms=[${(manifest.permissions ?? []).join(",")}]`);
  }

  fs.writeFileSync(path.join(OUT_DIR, "index.json"), JSON.stringify({ version: 1, plugins: index }, null, 2) + "\n");
  console.log(`Wrote ${index.length} validated Wasm plugin manifests to public/plugins/index.json`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
