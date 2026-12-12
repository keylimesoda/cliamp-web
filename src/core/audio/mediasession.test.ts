import { afterEach, expect, it, vi } from "vitest";
import { clearMediaSession, splitStreamTitle, updateMediaSession } from "./mediasession";

afterEach(() => vi.unstubAllGlobals());

it("clears spoken seek handlers when a live station becomes active", () => {
  const setActionHandler = vi.fn();
  const setPositionState = vi.fn();
  vi.stubGlobal("navigator", { mediaSession: { setActionHandler, setPositionState } });
  vi.stubGlobal("MediaMetadata", class {
    constructor(public init: unknown) {}
  });
  const controls = { play: vi.fn(), pause: vi.fn(), next: vi.fn(), prev: vi.fn() };
  updateMediaSession(
    { path: "book", title: "Book" },
    "playing",
    { ...controls, seekForward: vi.fn(), seekBackward: vi.fn(), seekTo: vi.fn() },
    { duration: 120, playbackRate: 1.5, position: 30 },
  );
  expect(setPositionState).toHaveBeenCalledWith({ duration: 120, playbackRate: 1.5, position: 30 });
  setActionHandler.mockClear();
  setPositionState.mockClear();
  updateMediaSession({ path: "radio", title: "Radio", live: true }, "playing", controls, null);
  for (const action of ["seekforward", "seekbackward", "seekto"]) expect(setActionHandler).toHaveBeenCalledWith(action, null);
  expect(setPositionState).toHaveBeenCalledWith();
});

it("splits Artist - Title from streamTitle and clears all handlers on clearMediaSession", () => {
  const setActionHandler = vi.fn();
  const ms: Record<string, unknown> = { setActionHandler, setPositionState: vi.fn() };
  vi.stubGlobal("navigator", { mediaSession: ms });
  vi.stubGlobal("MediaMetadata", class {
    constructor(public init: Record<string, unknown>) {}
  });
  updateMediaSession(
    { path: "radio", title: "Groove Salad", station: "SomaFM", streamTitle: "Boards of Canada - Roygbiv", artUrl: "https://example.test/art.jpg" },
    "playing",
    { play: vi.fn(), pause: vi.fn(), stop: vi.fn(), next: vi.fn(), prev: vi.fn() },
  );
  expect((ms.metadata as { init: Record<string, unknown> }).init).toMatchObject({
    title: "Roygbiv",
    artist: "Boards of Canada",
    artwork: [{ src: "https://example.test/art.jpg" }],
  });
  expect(splitStreamTitle("No separator")).toBeNull();

  setActionHandler.mockClear();
  clearMediaSession();
  expect(ms.metadata).toBeNull();
  expect(ms.playbackState).toBe("none");
  for (const action of ["play", "pause", "stop", "nexttrack", "previoustrack", "seekforward", "seekbackward", "seekto"]) {
    expect(setActionHandler).toHaveBeenCalledWith(action, null);
  }
});
