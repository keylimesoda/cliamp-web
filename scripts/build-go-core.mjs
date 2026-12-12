#!/usr/bin/env node
/**
 * Compiles upstream third_party/cliamp Go core packages into
 * public/wasm/cliamp-core.wasm using `go build -overlay` so the upstream
 * submodule stays 100% pristine and untouched.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLIAMP = path.join(ROOT, "third_party", "cliamp");
const OVERLAYS = path.join(ROOT, "go-engine", "overlays");
const CMD_MAIN = path.join(ROOT, "go-engine", "cmd", "webengine", "main.go");
const OUT_DIR = path.join(ROOT, "public", "wasm");

fs.mkdirSync(OUT_DIR, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cliamp-go-core-"));

try {
  // Dynamically strip syscall.O_NONBLOCK readLRCFile from upstream lyrics/lyrics.go
  // so submodule updates never drift from a hardcoded copy.
  const lyricsOrig = fs.readFileSync(path.join(CLIAMP, "lyrics", "lyrics.go"), "utf8");
  const readLrcStart = lyricsOrig.indexOf("func readLRCFile(");
  if (readLrcStart === -1) throw new Error("readLRCFile not found in upstream lyrics/lyrics.go");
  const readLrcEnd = lyricsOrig.indexOf("\n}\n", readLrcStart);
  if (readLrcEnd === -1) throw new Error("readLRCFile closing brace not found");
  const lyricsPatched = (lyricsOrig.slice(0, readLrcStart) + lyricsOrig.slice(readLrcEnd + 3))
    .replace('\t"syscall"\n', "")
    .replace('\t"io"\n', "")
    .replace('\t"os"\n', "");
  const lyricsPatchedPath = path.join(tmpDir, "lyrics_patched.go");
  fs.writeFileSync(lyricsPatchedPath, lyricsPatched);

  // Build Go -overlay map (keeps third_party/cliamp completely clean).
  const overlay = {
    Replace: {
      [path.join(CLIAMP, "internal", "fileutil", "lock_unix.go")]: path.join(OVERLAYS, "lock_unix.go"),
      [path.join(CLIAMP, "internal", "fileutil", "lock_other.go")]: path.join(OVERLAYS, "lock_other.go"),
      [path.join(CLIAMP, "lyrics", "lyrics.go")]: lyricsPatchedPath,
      [path.join(CLIAMP, "lyrics", "readfile_wasm.go")]: path.join(OVERLAYS, "lyrics_readfile_wasm.go"),
      [path.join(CLIAMP, "resolve", "resolve.go")]: path.join(OVERLAYS, "resolve_wasm.go"),
      [path.join(CLIAMP, "resolve", "ytdl_playlists.go")]: path.join(OVERLAYS, "resolve_empty_wasm.go"),
      [path.join(CLIAMP, "resolve", "related.go")]: path.join(OVERLAYS, "resolve_empty_wasm.go"),
      [path.join(CLIAMP, "resolve", "soundcloud_enrich.go")]: path.join(OVERLAYS, "resolve_empty_wasm.go"),
      [path.join(CLIAMP, "resolve", "xiaoyuzhou.go")]: path.join(OVERLAYS, "resolve_empty_wasm.go"),
      [path.join(CLIAMP, "cmd", "webengine", "main.go")]: CMD_MAIN,
    },
  };
  const overlayPath = path.join(tmpDir, "overlay.json");
  fs.writeFileSync(overlayPath, JSON.stringify(overlay, null, 2));

  const wasmOut = path.join(OUT_DIR, "cliamp-core.wasm");
  execFileSync(
    "go",
    ["build", "-overlay", overlayPath, "-trimpath", "-ldflags=-s -w", "-o", wasmOut, "./cmd/webengine"],
    {
      cwd: CLIAMP,
      env: { ...process.env, GOOS: "js", GOARCH: "wasm", CGO_ENABLED: "0" },
      stdio: "inherit",
    },
  );

  // Copy matching wasm_exec.js from the exact Go toolchain that compiled the Wasm.
  const goroot = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8" }).trim();
  const candidates = [
    path.join(goroot, "lib", "wasm", "wasm_exec.js"),
    path.join(goroot, "misc", "wasm", "wasm_exec.js"),
  ];
  const wasmExecSrc = candidates.find((p) => fs.existsSync(p));
  if (!wasmExecSrc) throw new Error(`wasm_exec.js not found under GOROOT ${goroot}`);
  fs.copyFileSync(wasmExecSrc, path.join(OUT_DIR, "wasm_exec.js"));

  const stat = fs.statSync(wasmOut);
  console.log(`Built public/wasm/cliamp-core.wasm (${(stat.size / (1024 * 1024)).toFixed(2)} MiB) + wasm_exec.js`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
