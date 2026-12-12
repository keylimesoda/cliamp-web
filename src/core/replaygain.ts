/**
 * ReplayGain 2.0 loudness normalization — powered by upstream cliamp's
 * internal/replaygain + dhowden/tag running inside cliamp-core.wasm.
 *
 * Fetches the initial header bytes of a CORS-readable audio file via HTTP
 * Range (capped at 256 KiB) and computes peak-safe dB gain for the Web Audio
 * ReplayGain GainNode.
 */
import { goCoreCall, isGoCoreAvailable } from "./goCore";

export type ReplayGainMode = "off" | "track" | "album";

export interface ReplayGainResult {
  ok: boolean;
  db: number;
  used: string;
}

const HEADER_BYTES = 262_144; // 256 KiB covers ID3v2, FLAC/Vorbis, Opus, and fast-start MP4 atoms

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Inspect audio tags for ReplayGain metadata via Go Core.
 * Returns { ok: false, db: 0 } cleanly on non-CORS streams or missing tags.
 */
export async function probeReplayGain(
  url: string,
  mode: ReplayGainMode,
  preamp = 0,
  signal?: AbortSignal,
): Promise<ReplayGainResult> {
  if (mode === "off" || !isGoCoreAvailable() || !/^https?:\/\//i.test(url)) {
    return { ok: false, db: 0, used: "" };
  }
  try {
    const res = await fetch(url, {
      headers: { Range: `bytes=0-${HEADER_BYTES - 1}` },
      signal,
    });
    if (!res.ok && res.status !== 206) return { ok: false, db: 0, used: "" };
    const buf = new Uint8Array(await res.arrayBuffer());
    const slice = buf.byteLength > HEADER_BYTES ? buf.subarray(0, HEADER_BYTES) : buf;
    const base64 = bytesToBase64(slice);
    const result = await goCoreCall<ReplayGainResult>("replaygain.analyze", { base64, mode, preamp }, 5_000);
    return result?.ok ? result : { ok: false, db: 0, used: "" };
  } catch {
    return { ok: false, db: 0, used: "" };
  }
}
