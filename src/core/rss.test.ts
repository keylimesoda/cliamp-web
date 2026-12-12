import { describe, expect, it } from "vitest";
import { decodeHtmlEntities, parseDuration } from "./rss";

describe("parseDuration", () => {
  it("parses seconds and human-readable podcast durations", () => {
    expect(parseDuration("42")).toBe(42);
    expect(parseDuration("03:45")).toBe(225);
    expect(parseDuration("1:02:03")).toBe(3723);
    expect(parseDuration("2h3m4s")).toBe(7384);
  });

  it("rejects empty and invalid clock-style durations", () => {
    expect(parseDuration("")).toBeUndefined();
    expect(parseDuration("   ")).toBeUndefined();
    expect(parseDuration("1:75")).toBeUndefined();
    expect(parseDuration("1:02:75")).toBeUndefined();
  });

  it("decodes HTML entities embedded inside CDATA titles", () => {
    expect(decodeHtmlEntities("Rock &amp; Roll &#8217;26 &quot;Live&quot;")).toBe("Rock & Roll ’26 \"Live\"");
  });
});
