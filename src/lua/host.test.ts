import { describe, expect, it, vi } from "vitest";
import { LuaHost, type PlayerSnapshot } from "./host";

function snapshot(streamTitle: string): PlayerSnapshot {
  return {
    track: null,
    streamTitle,
    state: "playing",
    position: 0,
    duration: 0,
    volumeDb: 0,
    speed: 1,
    mono: false,
    repeat: "off",
    shuffle: "off",
    eqPreset: "Flat",
    eqGains: Array(10).fill(0),
  };
}

describe("Lua stream title API", () => {
  it("reads the raw stream title and forwards an authorized display override", () => {
    const host = new LuaHost();
    const control = vi.fn();
    const messages: string[] = [];
    host.setBridge({ snapshot: () => snapshot("Raw title"), control });
    host.onMessage((message) => messages.push(message.text));
    host.load(`
      local p = plugin.register({name = "stream-title", permissions = {"control"}})
      p:on("app.start", function()
        cliamp.message(cliamp.player.stream_title())
        cliamp.player.set_stream_title("Artist - Song")
      end)
    `);

    host.dispatch("app.start");

    expect(messages).toEqual(["Raw title"]);
    expect(control).toHaveBeenCalledWith("set_stream_title", ["Artist - Song"]);
  });

  it("does not let plugins without control permission set the stream title", () => {
    const host = new LuaHost();
    const control = vi.fn();
    host.setBridge({ snapshot: () => snapshot(""), control });
    host.load(`
      local p = plugin.register({name = "read-only"})
      p:on("app.start", function() cliamp.player.set_stream_title("Not allowed") end)
    `);

    host.dispatch("app.start");

    expect(control).not.toHaveBeenCalled();
  });
});
