/**
 * Audio engine — the Web Audio pipeline, parity with cliamp's player:
 *
 *   <audio> → MediaElementSource → WSOLA worklet (pitch-preserving speed)
 *           → 10 peaking biquads (70 Hz … 16 kHz, Q 1.4)
 *           → analyser (mono tap for the visualizer)
 *           → volume gain → stereo out → destination
 *                          ↘ mono downmix → upmix → mono out → destination
 *
 * Spoken media uses native pitch-preserving playbackRate before Web Audio;
 * the worklet stays at unity so source time and audio consumption agree.
 *
 * Transitions: short finite tracks can be fetched/decoded ahead of time.
 * On end, the decoded next track enters the same DSP chain and the store
 * advances the playlist. This is best-effort, not sample-accurate gapless.
 *
 * The AudioContext is created lazily on first play (user gesture) so the
 * PWA can start suspended and unlock on the first tap.
 */
import { EQ_BANDS_HZ, EQ_BYPASS_EPS, EQ_Q, clampDb } from "../eq";
import { bandLevels, FFT_SIZE, Spectrum } from "../spectrum";
import { isSpokenTrack } from "../listening";
import {
  buildRelayStreamUrl,
  isRelayActive,
  isRelayedUrl,
  unwrapRelayUrl,
  withRelayIcyParam,
} from "../relay";
import type { PlaybackState, ResolvedSource, Track } from "../types";
import { HlsPlaylistError } from "./stream-error";
import type { PcmOutput } from "./aac-stream";

function isHlsTarget(url: URL): boolean {
  if (/\.m3u8$/i.test(url.pathname)) return true;
  const inner = unwrapRelayUrl(url.href);
  if (inner !== url.href) {
    try {
      return /\.m3u8$/i.test(new URL(inner).pathname);
    } catch {
      return false;
    }
  }
  return false;
}

class HlsMediaError extends Error {}

function mediaDecodeFailed(error: MediaError | null): boolean {
  return error?.code === 3 || error?.code === 4;
}

export const VOLUME_MIN_DB = -50;
export const VOLUME_MAX_DB = 6;
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 2.0;

function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

export interface EngineCallbacks {
  /** Fired when the current source reached its end (or the gapless bridge did). */
  onTrackEnd?: (promoted: boolean) => void;
  onError?: (message: string) => void;
}

export interface EngineSnapshot {
  state: PlaybackState;
  track: Track | null;
  volumeDb: number;
  muted: boolean;
  replayGainDb: number;
  speed: number;
  mono: boolean;
  eqGains: number[];
  dspAvailable: boolean;
}

export class AudioEngine {
  private cb: EngineCallbacks;
  private ctx: AudioContext | null = null;
  private processedElement = new Audio();
  private plainElement = new Audio();
  private element = this.processedElement;
  private graphInput: GainNode | null = null;
  private loadGeneration = 0;
  private preloadGeneration = 0;
  private preloadAbort: AbortController | null = null;
  private resumeCleanup: (() => void) | null = null;
  private seekable = false;
  private eqFilters: BiquadFilterNode[] = [];
  private replayGainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private leftAnalyser: AnalyserNode | null = null;
  private rightAnalyser: AnalyserNode | null = null;
  private stereoBufL: Float32Array<ArrayBuffer> | null = null;
  private stereoBufR: Float32Array<ArrayBuffer> | null = null;
  private stereoLevels: [number, number] = [0, 0];
  private volumeGain: GainNode | null = null;
  private stereoOut: GainNode | null = null;
  private monoOut: GainNode | null = null;
  private loading = false;
  private softwareStop: (() => void) | null = null;
  private hlsStop: (() => void) | null = null;
  private softwarePosition: (() => number) | null = null;

  private spectrum = new Spectrum();
  private bands = new Float32Array(10);
  private sampleBuf: Float32Array<ArrayBuffer> | null = null;
  private zeroBuf: Float32Array<ArrayBuffer> = new Float32Array(FFT_SIZE);
  private tickTimer: number | null = null;

  private track: Track | null = null;
  private state: PlaybackState = "stopped";
  private volumeDb = 0;
  private muted = false;
  private replayGainDb = 0;
  private speed = 1;
  private mono = false;
  private eqGains = new Array<number>(EQ_BANDS_HZ.length).fill(0);

  private gaplessBuffer: AudioBuffer | null = null;
  private gaplessSource: AudioBufferSourceNode | null = null;
  private gaplessStartedAt = 0;
  private gaplessOffset = 0;
  private gaplessTrack: Track | null = null;

  private listeners = new Set<(s: EngineSnapshot) => void>();
  private initPromise: Promise<void> | null = null;

  constructor(cb: EngineCallbacks = {}) {
    this.cb = cb;
    this.element.preload = "auto";
    this.plainElement.preload = "auto";
    for (const el of [this.processedElement, this.plainElement]) {
        const active = () => this.element === el && !this.gaplessSource && !this.softwareStop;
        for (const event of ["loadstart", "playing", "pause", "waiting", "stalled", "ended", "error"]) {
          el.addEventListener(event, () => {
            try { if (localStorage.getItem("cliamp-web:audio-debug") !== "1") return; }
            catch { return; }
            console.debug("[audio]", { event, active: active(), generation: this.loadGeneration,
              state: this.state, loading: this.loading, readyState: el.readyState,
              networkState: el.networkState, currentTime: el.currentTime,
              errorCode: el.error?.code, processed: el === this.processedElement });
          });
        }
        el.addEventListener("playing", () => { if (active() && !el.paused) this.setState("playing"); });
        el.addEventListener("pause", () => {
          if (!active() || this.loading || this.state === "stopped" || el.ended) return;
          // A failed media resource can queue `pause` before `error`. Keep the
          // store from mistaking that browser-generated pause for user intent;
          // the error path should own the transition and start recovery.
          if (el.error) {
            if (this.hlsStop && mediaDecodeFailed(el.error)) return;
            this.cb.onError?.(el.error.message || "playback error");
            return;
          }
          this.setState("paused");
        });
        el.addEventListener("waiting", () => { if (active() && !el.paused) this.setState("buffering"); });
        el.addEventListener("seeking", () => { if (active()) this.setState("seeking"); });
        el.addEventListener("seeked", () => { if (active()) this.setState(el.paused ? "paused" : "playing"); });
        el.addEventListener("ended", () => {
          if (!active()) return;
          if (this.track?.live || this.track?.stream) {
            if (!this.loading && this.state !== "paused") this.cb.onError?.("Live stream ended");
          }
          else this.handleEnded();
        });
        el.addEventListener("error", () => {
          if (this.hlsStop && mediaDecodeFailed(el.error)) return;
          if (active() && !this.loading && el.error && this.state !== "stopped") this.cb.onError?.(el.error.message || "playback error");
        });
      }
  }

  // ---- lifecycle ------------------------------------------------------

  /** Create the AudioContext and graph. Idempotent. Call from a user gesture. */
  async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const ctx = new AudioContext({ latencyHint: "interactive" });
      this.ctx = ctx;
      void ctx.resume().catch(() => {});

      const source = ctx.createMediaElementSource(this.processedElement);
      this.graphInput = ctx.createGain();
      source.connect(this.graphInput);

      let prev: AudioNode = this.graphInput;
      this.eqFilters = EQ_BANDS_HZ.map((f) => {
        const b = ctx.createBiquadFilter();
        b.type = "peaking";
        b.frequency.value = f;
        b.Q.value = EQ_Q;
        b.gain.value = 0;
        prev.connect(b);
        prev = b;
        return b;
      });

      const rg = ctx.createGain();
      this.replayGainNode = rg;
      rg.gain.value = dbToGain(this.replayGainDb);
      prev.connect(rg);
      prev = rg;

      // Optional true L/R stereo tap for the Stereo visualizer.
      // Route through an explicit 2-channel "speakers" node so mono sources
      // upmix cleanly to both L and R (matching real speaker output).
      if (typeof ctx.createChannelSplitter === "function") {
        const stereoTap = ctx.createGain();
        stereoTap.channelCount = 2;
        stereoTap.channelCountMode = "explicit";
        stereoTap.channelInterpretation = "speakers";
        const splitter = ctx.createChannelSplitter(2);
        const left = ctx.createAnalyser();
        const right = ctx.createAnalyser();
        left.fftSize = 512;
        right.fftSize = 512;
        prev.connect(stereoTap);
        stereoTap.connect(splitter);
        splitter.connect(left, 0);
        splitter.connect(right, 1);
        this.leftAnalyser = left;
        this.rightAnalyser = right;
        this.stereoBufL = new Float32Array(left.fftSize);
        this.stereoBufR = new Float32Array(right.fftSize);
      }

      // Side-tap mono downmix analyser for spectrum & waveform visualizers,
      // keeping the main signal path cleanly stereo.
      const analyserMix = ctx.createGain();
      analyserMix.channelCount = 1;
      analyserMix.channelCountMode = "explicit";
      analyserMix.channelInterpretation = "speakers";
      const analyser = ctx.createAnalyser();
      this.analyser = analyser;
      analyser.fftSize = FFT_SIZE;
      prev.connect(analyserMix);
      analyserMix.connect(analyser);

      const volume = ctx.createGain();
      this.volumeGain = volume;
      volume.gain.value = this.muted ? 0 : dbToGain(this.volumeDb);
      prev.connect(volume);

      const stereo = ctx.createGain();
      this.stereoOut = stereo;
      stereo.gain.value = 1;
      volume.connect(stereo);
      stereo.connect(ctx.destination);

      const monoDown = ctx.createGain();
      monoDown.channelCount = 1;
      monoDown.channelCountMode = "explicit";
      monoDown.channelInterpretation = "speakers";
      const monoUp = ctx.createGain();
      monoUp.channelCount = 2;
      monoUp.channelCountMode = "explicit";
      monoUp.channelInterpretation = "speakers";
      const monoOut = ctx.createGain();
      this.monoOut = monoOut;
      monoOut.gain.value = 0;
      volume.connect(monoDown);
      monoDown.connect(monoUp);
      monoUp.connect(monoOut);
      monoOut.connect(ctx.destination);

      this.sampleBuf = new Float32Array(analyser.fftSize);

      this.setEqGains(this.eqGains);
      this.setMono(this.mono);
      this.applyPlaybackRate();
    })();
    return this.initPromise;
  }

  // ---- transport ------------------------------------------------------

  /** Load and play a track from a resolved source. */
  async load(track: Track, src: ResolvedSource, startAtSec = 0): Promise<void> {
    const generation = ++this.loadGeneration;
    this.softwareStop?.();
    this.hlsStop?.();
    // Podcast enclosures use the standalone element immediately: they do not
    // need a worklet or CORS permission and retain the initiating touch gesture.
    if (src.direct) {
      this.loading = true;
      this.element.pause();
      this.resumeCleanup?.();
      this.track = track;
      this.applyPlaybackRate();
      this.seekable = src.seekable === true;
      this.stopGapless();
      this.processedElement.pause();
      this.element = this.plainElement;
      this.bands.fill(0);
      this.sampleBuf?.fill(0);
      const el = this.element;
      el.volume = Math.min(1, dbToGain(this.volumeDb));
      el.playbackRate = this.speed;
      el.src = src.url;
      el.load();
      this.applyResume(el, src, startAtSec);
      try { await el.play(); }
      catch (e) { if (generation === this.loadGeneration) { this.loading = false; throw e; } }
      if (generation !== this.loadGeneration) return;
      this.loading = false;
      this.notify();
      return;
    }
    await this.init();
    if (generation !== this.loadGeneration) return;
    const ctx = this.ctx!;
    this.loading = true;
    this.element.pause();
    this.resumeCleanup?.();
    this.track = track;
    this.applyPlaybackRate();
    this.seekable = src.seekable === true;
    this.stopGapless();
    this.setState("stopped");
    await ctx.resume();
    if (generation !== this.loadGeneration) return;
    const el = this.processedElement;
    this.element = el;
    const abortEl = (media: HTMLAudioElement) => {
      media.pause();
      if (track.live || track.stream) {
        media.removeAttribute?.("src");
        media.load();
      }
    };
    const relayedLiveRadio = Boolean((track.live || track.stream) && isRelayedUrl(src.url));
    try {
      // Prefer CORS mode: crossOrigin="anonymous" lets the worklet and
      // analyser read real samples (speed + visualizer work).
      el.crossOrigin = "anonymous";
      el.src = src.url;
      el.load();
      this.applyResume(el, src, startAtSec);
      if (relayedLiveRadio) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            el.play(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new DOMException("Relayed stream playback timed out", "NotSupportedError")),
                4500,
              );
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } else {
        await el.play();
      }
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
        this.loading = false;
        throw error;
      }
      // Close the failed/hung live socket immediately so retries never pile up
      // orphaned streams against the relay's concurrent stream limit.
      abortEl(el);
      this.resumeCleanup?.();

      // Some mobile/embedded Chromium builds hang on relayed ADTS AAC inside
      // <audio> instead of rejecting with NotSupportedError; decode via WASM.
      if (relayedLiveRadio && error instanceof DOMException && error.name === "NotSupportedError") {
        try {
          await this.playSoftwareAudio(async (signal, output) => {
            const { decodeAacStream } = await import("./aac-stream");
            await decodeAacStream(withRelayIcyParam(src.url), signal, output, undefined, (streamTitle) => {
              if (generation === this.loadGeneration) this.updateTrack(track.path, { streamTitle });
            });
          });
          if (generation !== this.loadGeneration) return;
          this.loading = false;
          this.notify();
          return;
        } catch (aacErr) {
          if (generation !== this.loadGeneration) return;
          if (aacErr instanceof HlsPlaylistError) {
            await this.playHls(aacErr.url, generation);
            if (generation !== this.loadGeneration) return;
            this.loading = false;
            this.notify();
            return;
          }
          // Not ADTS AAC or WASM failed — continue to unconnected <audio> fallback.
        }
      }

      // A media element connected to Web Audio is silenced by CORS even
      // when routed around a worklet. Use an unconnected element instead.
      const plain = this.plainElement;
      this.element = plain;
      plain.src = src.url;
      plain.load();
      plain.volume = Math.min(1, dbToGain(this.volumeDb));
      plain.playbackRate = this.speed;
      this.applyResume(plain, src, startAtSec);
      try { await plain.play(); }
      catch (e) {
        if (generation !== this.loadGeneration) return;
        try {
          const url = new URL(src.url, document.baseURI);
          if (track.provider !== "radio" || !track.live || url.username || url.password ||
              (url.protocol !== "https:" && url.protocol !== "http:")) throw e;
          if (e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "AbortError")) throw e;
          if (isHlsTarget(url)) {
            await this.playHls(url.href, generation);
          } else if (e instanceof DOMException && e.name === "NotSupportedError") {
            const tryAac = async (targetUrl: string, httpFallback?: string) => {
              await this.playSoftwareAudio(async (signal, output) => {
                const { decodeAacStream } = await import("./aac-stream");
                await decodeAacStream(targetUrl, signal, output, httpFallback, (streamTitle) => {
                  if (generation === this.loadGeneration) this.updateTrack(track.path, { streamTitle });
                });
              });
            };
            // A plain audio element can auto-upgrade HTTP media, but fetch()
            // needs an explicit HTTPS URL to read bytes for the AAC decoder.
            const relayed = isRelayedUrl(url.href);
            const httpFallback = !relayed && url.protocol === "http:" ? url.href : undefined;
            const primaryAacUrl = relayed
              ? withRelayIcyParam(url.href)
              : (() => { const u = new URL(url.href); u.protocol = "https:"; return u.href; })();
            try {
              await tryAac(primaryAacUrl, httpFallback);
            } catch (aacError) {
              if (generation !== this.loadGeneration) throw aacError;
              if (aacError instanceof HlsPlaylistError) {
                await this.playHls(aacError.url, generation);
              } else if (!relayed && isRelayActive()) {
                // Retry CORS-blocked or broken-TLS AAC/HLS stream via configured relay.
                const relayUrl = buildRelayStreamUrl(src.url, { icy: true });
                try {
                  await tryAac(relayUrl);
                } catch (relayAacErr) {
                  if (relayAacErr instanceof HlsPlaylistError && generation === this.loadGeneration) {
                    await this.playHls(relayAacErr.url, generation);
                  } else {
                    throw relayAacErr;
                  }
                }
              } else {
                throw aacError;
              }
            }
          } else if (!isRelayedUrl(src.url) && isRelayActive()) {
            // Direct HTTPS stream failed (e.g., CORS/TLS/PLS wrapper); retry via relay.
            const relayUrl = buildRelayStreamUrl(src.url);
            el.crossOrigin = "anonymous";
            el.src = relayUrl;
            el.load();
            this.element = el;
            await el.play();
          } else {
            throw e;
          }
        } finally {
          if (generation === this.loadGeneration) this.loading = false;
        }
      }
    }
    if (generation !== this.loadGeneration) return;
    this.loading = false;
    this.notify();
  }

  private async playHls(source: string, generation: number): Promise<void> {
    const url = new URL(source);
    if (document.location.protocol === "https:" && url.protocol === "http:" && !isRelayedUrl(url.href)) {
      url.protocol = "https:";
    }
    const playSoftware = () => this.playSoftwareAudio(async (signal, output) => {
      const { decodeHlsAudio } = await import("./hls-software");
      await decodeHlsAudio(url.href, signal, output);
    });
    try {
      await this.playHlsMedia(url.href, generation, playSoftware);
    } catch (error) {
      if (generation !== this.loadGeneration) throw error;
      if (error instanceof HlsMediaError) {
        await playSoftware();
        return;
      }
      // If a direct HTTPS HLS manifest/segment failed (often due to CORS or HTTP segments),
      // retry once via the configured relay, which rewrites segment URLs cleanly.
      if (!isRelayedUrl(source) && isRelayActive()) {
        await this.playHls(buildRelayStreamUrl(source), generation);
        return;
      }
      throw error;
    }
  }

  private async playHlsMedia(source: string, generation: number, playSoftware: () => Promise<void>): Promise<void> {
    const { default: Hls } = await import("hls.js");
    if (generation !== this.loadGeneration) return;
    if (!Hls.isSupported()) throw new HlsMediaError("Browser HLS unavailable");
    for (const media of [this.processedElement, this.plainElement]) {
      media.pause();
      media.removeAttribute("src");
      media.load();
    }
    const el = this.processedElement;
    this.element = el;
    el.crossOrigin = "anonymous";
    this.setState("buffering");
    const hls = new Hls();
    await new Promise<void>((resolve, reject) => {
      let started = false;
      this.hlsStop = () => {
        this.hlsStop = null;
        el.removeEventListener("error", onMediaError);
        hls.destroy();
        if (!started) reject(new DOMException("Playback cancelled", "AbortError"));
      };
      const fail = (error: Error) => {
        if (generation !== this.loadGeneration || !this.hlsStop) return;
        if (!started) reject(error);
        this.hlsStop();
        if (!started) return;
        if (error instanceof HlsMediaError) {
          void playSoftware().catch((failure: unknown) => {
            if (generation === this.loadGeneration) {
              this.cb.onError?.(failure instanceof Error ? failure.message : "Stream unavailable");
            }
          });
        } else {
          this.cb.onError?.(error.message);
        }
      };
      const onMediaError = () => {
        if (mediaDecodeFailed(el.error)) fail(new HlsMediaError(el.error!.message));
      };
      el.addEventListener("error", onMediaError);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        const error = data.error ?? new Error("Stream unavailable");
        fail(data.type === Hls.ErrorTypes.MEDIA_ERROR ? new HlsMediaError(error.message) : error);
      });
      hls.once(Hls.Events.MANIFEST_PARSED, () => {
        void el.play().then(() => {
          if (generation !== this.loadGeneration || !this.hlsStop) return;
          started = true;
          resolve();
        }, (error: Error) => {
          const unsupported = error.name === "NotSupportedError" || mediaDecodeFailed(el.error);
          fail(unsupported ? new HlsMediaError(error.message) : error);
        });
      });
      hls.once(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(source));
      hls.attachMedia(el);
    });
  }

  private async playSoftwareAudio(decode: (signal: AbortSignal, output: PcmOutput) => Promise<void>): Promise<void> {
    const ctx = this.ctx!;
    const controller = new AbortController();
    const { signal } = controller;
    const scheduled = new Set<AudioBufferSourceNode>();
    let next = 0;
    let firstSampleAt = 0;
    let started = false;
    this.softwarePosition = () => Math.max(0, Math.min(ctx.currentTime, next) - firstSampleAt);
    this.softwareStop = () => {
      controller.abort();
      for (const node of scheduled) { node.onended = null; node.stop(); node.disconnect(); }
      scheduled.clear();
      this.softwareStop = null;
      this.softwarePosition = null;
    };
    for (const media of [this.processedElement, this.plainElement]) {
      media.removeAttribute("src");
      media.load();
    }
    this.element = this.processedElement;
    this.setState("buffering");
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      void decode(signal, async (planes, rate) => {
        while (next - ctx.currentTime > 0.75) {
          signal.throwIfAborted();
          await new Promise((done) => setTimeout(done, 50));
        }
        signal.throwIfAborted();
        const buffer = ctx.createBuffer(planes.length, planes[0].length, rate);
        planes.forEach((plane, channel) => buffer.getChannelData(channel).set(plane));
        const node = ctx.createBufferSource();
        node.buffer = buffer;
        node.connect(this.graphInput!);
        scheduled.add(node);
        node.onended = () => {
          scheduled.delete(node);
          node.disconnect();
          if (!scheduled.size && !signal.aborted) this.setState("buffering");
        };
        const at = Math.max(next, ctx.currentTime + (next > ctx.currentTime ? 0 : 0.12));
        if (!started) firstSampleAt = at;
        node.start(at);
        next = at + buffer.duration;
        this.setState("playing");
        started = true;
        resolve();
      }).catch((error: unknown) => {
        if (signal.aborted) return;
        try {
          if (localStorage.getItem("cliamp-web:audio-debug") === "1") console.debug("[audio] WASM failed", error);
        } catch { /* Diagnostics are optional. */ }
        if (!started) reject(error);
        this.softwareStop?.();
        if (started) this.cb.onError?.(error instanceof Error ? error.message : "Stream unavailable");
      });
    });
  }

  private applyResume(el: HTMLAudioElement, src: ResolvedSource, startAtSec: number): void {
    if (startAtSec <= 0 || !src.seekable) return;
    const onMeta = () => {
      el.currentTime = Math.min(startAtSec, Math.max(0, (el.duration || Infinity) - 1));
    };
    if (el.readyState >= 1) onMeta();
    else {
      el.addEventListener("loadedmetadata", onMeta, { once: true });
      this.resumeCleanup = () => el.removeEventListener("loadedmetadata", onMeta);
    }
  }

  async play(): Promise<void> {
    if (this.element === this.plainElement) {
      await this.element.play();
      this.setState("playing");
      return;
    }
    await this.init();
    const ctx = this.ctx!;
    await ctx.resume();
    if (this.gaplessSource) { this.setState("playing"); return; }
    await this.element.play();
    this.setState("playing");
  }

  pause(): void {
    this.loadGeneration++;
    this.loading = false;
    this.softwareStop?.();
    this.hlsStop?.();
    if (this.gaplessSource && this.ctx) this.ctx.suspend();
    else {
      this.element.pause();
      if (this.track?.live || this.track?.stream) {
        this.element.removeAttribute?.("src");
        this.element.load();
      }
    }
    this.setState("paused");
  }

  /** Stop playback, reset position, and clear active decoders/preloads. */
  stop(): void {
    this.loadGeneration++;
    this.loading = false;
    this.resumeCleanup?.();
    this.softwareStop?.();
    this.hlsStop?.();
    this.stopGapless();
    this.clearPreload();
    this.element.pause();
    if (this.track?.live || this.track?.stream) {
      this.element.removeAttribute?.("src");
      this.element.load();
    }
    try {
      if (this.seekable && Number.isFinite(this.element.currentTime)) this.element.currentTime = 0;
    } catch { /* ignore */ }
    this.stereoLevels = [0, 0];
    this.setState("stopped");
  }

  /** Seek within the current (finite) source. */
  seek(sec: number): void {
    if (!this.track) return;
    if (!this.seekable || !Number.isFinite(sec)) return;
    this.clearPreload();
    if (this.gaplessSource && this.ctx) {
      const buffer = this.gaplessSource.buffer;
      if (!buffer) return;
      const src = this.gaplessSource;
      src.onended = null;
      try { src.stop(); } catch { /* not running */ }
      this.gaplessSource = null;
      const s = this.ctx.createBufferSource();
      s.buffer = buffer;
      if (s.playbackRate) s.playbackRate.value = this.speed;
      s.connect(this.graphInput!);
      s.onended = () => this.handleBufferEnd();
      s.start(0, Math.max(0, Math.min(sec, buffer.duration - 0.05)));
      this.gaplessSource = s;
      this.gaplessStartedAt = this.ctx.currentTime;
      this.gaplessOffset = Math.max(0, Math.min(sec, buffer.duration));
      return;
    }
    if (this.state === "stopped") return;
    this.element.currentTime = Math.max(0, sec);
  }
  // ---- mixing ---------------------------------------------------------

  private applyVolume(): void {
    const gain = this.muted ? 0 : dbToGain(this.volumeDb);
    if (this.volumeGain) this.volumeGain.gain.value = gain;
    this.plainElement.volume = Math.min(1, gain);
  }

  setVolumeDb(db: number): void {
    if (!Number.isFinite(db)) return;
    this.volumeDb = Math.min(VOLUME_MAX_DB, Math.max(VOLUME_MIN_DB, db));
    this.applyVolume();
    this.notify();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyVolume();
    this.notify();
  }

  setReplayGainDb(db: number): void {
    this.replayGainDb = Number.isFinite(db) ? Math.max(-24, Math.min(18, db)) : 0;
    if (this.replayGainNode) this.replayGainNode.gain.value = dbToGain(this.replayGainDb);
    this.notify();
  }

  setEqGains(gains: number[]): void {
    for (let i = 0; i < this.eqGains.length; i++) {
      this.eqGains[i] = clampDb(gains[i] ?? 0);
    }
    for (let i = 0; i < this.eqFilters.length; i++) {
      const g = this.eqGains[i];
      this.eqFilters[i].gain.value = Math.abs(g) < EQ_BYPASS_EPS ? 0 : g;
    }
    this.notify();
  }

  setSpeed(ratio: number): void {
    if (!Number.isFinite(ratio)) return;
    this.speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, ratio));
    this.applyPlaybackRate();
    this.notify();
  }

  setMono(on: boolean): void {
    this.mono = on;
    if (this.monoOut && this.stereoOut) {
      this.monoOut.gain.value = on ? 1 : 0;
      this.stereoOut.gain.value = on ? 0 : 1;
    }
    this.notify();
  }

  // ---- gapless --------------------------------------------------------

  /** Fetch + decode the next finite track in the background. */
  armGapless(track: Track, url: string, headers?: Record<string, string>): void {
    if (!this.ctx) return;
    this.clearPreload();
    // Avoid decoding long podcasts or unbounded downloads into car memory.
    if (!track.durationSecs || track.durationSecs > 600 || track.live || isSpokenTrack(track) || isSpokenTrack(this.track)) return;
    const generation = this.preloadGeneration;
    const abort = new AbortController();
    this.preloadAbort = abort;
    const ctx = this.ctx;
    fetch(url, { headers, signal: abort.signal })
      .then(async (res) => {
        if (!res.ok || !res.body) throw new Error("Preload unavailable");
        const reader = res.body.getReader();
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 32 * 1024 * 1024) { await reader.cancel(); throw new Error("Preload too large"); }
            chunks.push(value);
          }
          return new Blob(chunks).arrayBuffer();
        } finally { reader.releaseLock(); }
      })
      .then((data) => ctx.decodeAudioData(data))
      .then((buf) => {
        if (generation === this.preloadGeneration && buf.length > 0) {
          this.gaplessTrack = track;
          this.gaplessBuffer = buf;
        }
      })
      .catch(() => {
        if (generation === this.preloadGeneration) this.clearPreload();
      });
  }

  /** Invalidate pending downloads without interrupting a playing bridge. */
  clearPreload(): void {
    this.preloadGeneration++;
    this.preloadAbort?.abort();
    this.preloadAbort = null;
    this.gaplessBuffer = null;
    this.gaplessTrack = null;
  }

  /** Drop a pending gapless buffer and stop any running bridge. */
  stopGapless(): void {
    this.clearPreload();
    if (this.gaplessSource) {
      this.gaplessSource.onended = null;
      try { this.gaplessSource.stop(); } catch { /* not running */ }
      this.gaplessSource = null;
    }
  }

  private handleEnded(): void {
    const promoted = this.gaplessBuffer !== null;
    // Element source reached its end.
    if (this.gaplessBuffer) {
      // The preloaded buffer IS the next track: play it now (gapless),
      // then let the store advance + preload the one after.
      this.startGaplessBuffer();
    } else {
      this.setState("stopped");
    }
    this.cb.onTrackEnd?.(promoted);
  }

  private handleBufferEnd(): void {
    this.gaplessSource = null;
    this.handleEnded();
  }

  private startGaplessBuffer(): void {
    const buf = this.gaplessBuffer!;
    this.gaplessBuffer = null;
    if (this.gaplessTrack) {
      this.track = this.gaplessTrack;
      this.gaplessTrack = null;
      this.notify();
    }
    const s = this.ctx!.createBufferSource();
    s.buffer = buf;
    if (s.playbackRate) s.playbackRate.value = this.speed;
    // Both media elements and decoded bridges share the EQ/ReplayGain pipeline.
    this.seekable = true;
    s.connect(this.graphInput!);
    s.onended = () => this.handleBufferEnd();
    s.start();
    this.gaplessSource = s;
    this.gaplessStartedAt = this.ctx!.currentTime;
    this.gaplessOffset = 0;
    this.setState("playing");
  }

  private applyPlaybackRate(): void {
    // Use the browser's pitch-preserving media transport rate for all finite
    // media so clock, seeking, duration, and stereo phase stay exact.
    const rate = this.track?.live ? 1 : this.speed;
    this.processedElement.preservesPitch = true;
    this.plainElement.preservesPitch = true;
    this.processedElement.defaultPlaybackRate = rate;
    this.plainElement.defaultPlaybackRate = rate;
    this.processedElement.playbackRate = rate;
    this.plainElement.playbackRate = rate;
    if (this.gaplessSource?.playbackRate) {
      this.gaplessSource.playbackRate.value = rate;
    }
  }

  // ---- state / queries ------------------------------------------------

  private setState(s: PlaybackState): void {
    if (this.state === s) return;
    this.state = s;
    this.notify();
  }

  private notify(): void {
    for (const fn of this.listeners) fn(this.snapshot());
  }

  snapshot(): EngineSnapshot {
    return {
      state: this.state,
      track: this.track,
      volumeDb: this.volumeDb,
      muted: this.muted,
      replayGainDb: this.replayGainDb,
      speed: this.speed,
      mono: this.mono,
      eqGains: [...this.eqGains],
      dspAvailable: this.element !== this.plainElement,
    };
  }

  updateTrack(path: string, patch: Partial<Track>): void {
    if (this.track?.path === path) this.track = { ...this.track, ...patch };
    if (this.gaplessTrack?.path === path) this.gaplessTrack = { ...this.gaplessTrack, ...patch };
    this.notify();
  }

  subscribe(fn: (s: EngineSnapshot) => void): () => void {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  /** True when the WASM software decoder (with inline ICY extraction) is active. */
  isSoftwareAudio(): boolean {
    return this.softwareStop !== null;
  }

  /** Current playback position in seconds (0 for unknown/live). */
  getPosition(): number {
    if (this.softwarePosition) return this.softwarePosition();
    if (this.element === this.plainElement) {
      const position = this.element.currentTime;
      return Number.isFinite(position) ? position : 0;
    }
    if (!this.ctx) return 0;
    if (this.gaplessSource) {
      return this.gaplessOffset + (this.ctx.currentTime - this.gaplessStartedAt) * this.speed;
    }
    const t = this.element.currentTime;
    return Number.isFinite(t) ? t : 0;
  }

  /** Duration in seconds (0 for unknown/live). */
  getDuration(): number {
    if (this.softwareStop) return 0;
    if (this.gaplessSource) return this.gaplessSource.buffer?.duration ?? 0;
    const d = this.element.duration;
    return Number.isFinite(d) ? d : 0;
  }

  /** True while the current source is finite and seekable. */
  isSeekable(): boolean {
    return this.seekable && !this.track?.live && this.getDuration() > 0;
  }

  // ---- visualizer tap -------------------------------------------------

  /** 10 smoothed bands, 0..1. Updated while playing; decays while paused. */
  getBands(): Float32Array {
    return this.bands;
  }

  /** Time-domain tap for waveform visualizers; null before boot. */
  getWaveform(): Float32Array<ArrayBuffer> | null {
    return this.sampleBuf;
  }

  /** Real L/R RMS levels (0..1) from stereo channel splitter, or [0,0]. */
  getStereoLevels(): [number, number] {
    return this.stereoLevels;
  }

  startTick(): void {
    if (this.tickTimer !== null || !this.ctx || !this.analyser) return;
    const rms = (buf: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      return Math.min(1, Math.sqrt(sum / buf.length) * 2.5);
    };
    this.tickTimer = window.setInterval(() => {
      const ctx = this.ctx!;
      if (this.state === "stopped") {
        this.spectrum.reset();
        this.bands.fill(0);
        this.stereoLevels = [0, 0];
        if (this.sampleBuf) this.sampleBuf.fill(0);
        return;
      }
      const dspLive = this.element !== this.plainElement || Boolean(this.gaplessSource) || Boolean(this.softwareStop);
      if (this.state === "playing" && ctx.state === "running" && dspLive) {
        this.analyser!.getFloatTimeDomainData(this.sampleBuf!);
        const raw = bandLevels(this.sampleBuf!, ctx.sampleRate);
        const smooth = this.spectrum.push(raw);
        for (let i = 0; i < this.bands.length; i++) this.bands[i] = smooth[i];
        if (this.leftAnalyser && this.rightAnalyser && this.stereoBufL && this.stereoBufR) {
          this.leftAnalyser.getFloatTimeDomainData(this.stereoBufL);
          this.rightAnalyser.getFloatTimeDomainData(this.stereoBufR);
          this.stereoLevels = [rms(this.stereoBufL), rms(this.stereoBufR)];
        }
      } else {
        // Paused/buffering or non-CORS plain playback: decay to rest.
        const smooth = this.spectrum.push(bandLevels(this.zeroBuf, ctx.sampleRate));
        for (let i = 0; i < this.bands.length; i++) this.bands[i] = smooth[i];
        this.stereoLevels = [0, 0];
        if (this.sampleBuf) this.sampleBuf.fill(0);
      }
    }, 33);
  }

  stopTick(): void {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}
