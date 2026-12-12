import { describe, expect, it } from "vitest";
import { hasEmbeddedAuthParams, registerArtworkResolver, resolveArtworkUrl, scrubArtworkUrl, scrubTrackSecrets } from "./artwork";

describe("artwork secret scrubbing", () => {
  it("converts legacy Plex and Navidrome signed artUrls into token-free refs", () => {
    const plex = scrubTrackSecrets({
      path: "plex://srv1/track/42",
      title: "Song",
      artUrl: "https://plex.example.test/library/metadata/42/thumb/1?X-Plex-Token=SECRET",
      providerMeta: { serverId: "srv1" },
    });
    expect(plex.artUrl).toBe("plex-art://srv1/%2Flibrary%2Fmetadata%2F42%2Fthumb%2F1");
    expect(plex.artUrl).not.toContain("SECRET");

    const navi = scrubTrackSecrets({
      path: "navidrome://song/10",
      title: "Song",
      artUrl: "https://music.example.test/rest/getCoverArt?u=alice&t=deadbeef&s=salt&id=al-99",
    });
    expect(navi.artUrl).toBe("navidrome-art://al-99");
    expect(navi.artUrl).not.toContain("deadbeef");
  });

  it("strips unrecognized credentialed URLs and resolves registered schemes on demand", () => {
    expect(hasEmbeddedAuthParams("https://abs.test/cover?token=secret")).toBe(true);
    expect(scrubArtworkUrl("https://abs.test/cover?token=secret")).toBeUndefined();
    expect(resolveArtworkUrl("https://abs.test/cover?token=secret")).toBeUndefined();
    registerArtworkResolver("test-art", (ref) => `https://signed.test/${ref.slice("test-art://".length)}?sig=1`);
    expect(resolveArtworkUrl("test-art://abc")).toBe("https://signed.test/abc?sig=1");
  });
});
