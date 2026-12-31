import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, test } from "node:test";

const require = createRequire(import.meta.url);

// The page and hls.js are fakes: a player that starts on Track 1 and lists its tracks when
// told to, and the track dropdown.
const globals = globalThis as unknown as Record<string, unknown>;

class FakeHls {
  static players: FakeHls[] = [];
  static Events = {
    MANIFEST_PARSED: "manifest",
    AUDIO_TRACKS_UPDATED: "tracks",
    FRAG_LOADED: "frag",
    ERROR: "error",
  };
  static ErrorTypes = {};
  static isSupported = () => true;
  audioTrack = 0;
  audioTracks: object[] = [];
  handlers = new Map<string, () => void>();
  constructor() {
    FakeHls.players.push(this);
  }
  on(event: string, handler: () => void) {
    this.handlers.set(event, handler);
  }
  loadSource() {}
  attachMedia() {}
  destroy() {}
  listTracks(count: number) {
    this.audioTracks = Array.from({ length: count }, () => ({}));
    this.handlers.get("tracks")?.();
  }
}

describe("the preview's audio track", () => {
  const real = { ...globals };
  let elements: Map<string, Record<string, unknown>>;
  const element = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = {
        value: "",
        classList: {
          add() {},
          remove() {},
          toggle() {},
          contains: () => false,
        },
        setAttribute() {},
        removeAttribute() {},
        pause() {},
        load() {},
        buffered: [],
      };
      elements.set(id, el);
    }
    return el;
  };

  beforeEach(() => {
    elements = new Map();
    FakeHls.players = [];
    globals.Hls = FakeHls;
    globals.document = { getElementById: element, addEventListener() {} };
    globals.window = { addEventListener() {} };
    globals.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ hlsUrl: "/preview.m3u8" }),
    });
  });
  afterEach(() => {
    for (const name of ["Hls", "document", "window", "fetch"])
      globals[name] = real[name];
  });

  test("a new player starts on the chosen track, and another video on Track 1", async () => {
    // Loaded here: the module wants a document.
    const preview =
      require("../public/ts/features/preview.ts") as typeof import("../public/ts/features/preview.ts");
    const audioTracks = [0, 1, 2].map((index) => ({
      index,
    })) as unknown as NonNullable<
      Parameters<typeof preview.setPreviewFile>[0]
    >["audioTracks"];
    const select = element("preview-audio-select");
    const started = () => {
      const player = FakeHls.players.at(-1)!;
      player.listTracks(3);
      return player.audioTrack;
    };

    preview.setPreviewFile({ name: "a.ts", audioTracks });
    // Chosen before the preview is started.
    select.value = "2";
    preview.previewTrackChange();
    await preview.togglePreview();
    assert.equal(started(), 2);

    select.value = "1";
    preview.previewTrackChange();
    assert.equal(FakeHls.players.at(-1)!.audioTrack, 1);
    preview.reloadPreview();
    assert.equal(FakeHls.players.length, 2);
    assert.equal(started(), 1);

    preview.setPreviewFile({ name: "b.ts", audioTracks });
    assert.equal(select.value, "0");
    await preview.togglePreview();
    assert.equal(started(), 0);
    await preview.stopCurrentPreview();
  });
});
