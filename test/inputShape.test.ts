import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ProbeResult } from "../src/services/mediaProbe.ts";
import { formatDifferences } from "../src/utils/inputShape.ts";

const track = (sampleRate: number, channels: number, codec = "aac") => ({
  index: 0,
  codec,
  sampleRate,
  channels,
  profile: "LC",
  language: null,
  title: null,
  pid: null,
});

function probe(
  over: Partial<NonNullable<ProbeResult["video"]>> = {},
  tracks = [track(48000, 2)],
): ProbeResult {
  return {
    video: {
      codec: "h264",
      profile: "High",
      level: "4.2",
      width: 1920,
      height: 1080,
      fps: 50,
      fieldOrder: "progressive",
      ...over,
    },
    audio: null,
    audioTracks: tracks,
  };
}

describe("formatDifferences", () => {
  test("the same format: nothing, whatever the level", () => {
    assert.deepEqual(formatDifferences(probe(), probe({ level: "4.0" })), []);
  });

  test("names each video difference, the played input first", () => {
    assert.deepEqual(
      formatDifferences(
        probe(),
        probe({
          codec: "hevc",
          profile: "Main",
          width: 1280,
          height: 720,
          fps: 25,
          fieldOrder: "tt",
        }),
      ),
      [
        "video codec (h264 vs hevc)",
        "profile (High vs Main)",
        "resolution (1920x1080 vs 1280x720)",
        "frame rate (50 vs 25 fps)",
        "interlacing (progressive vs interlaced)",
      ],
    );
  });

  test("frame rates that only round differently are the same; a fraction is shown", () => {
    assert.deepEqual(
      formatDifferences(probe({ fps: 25 }), probe({ fps: 25.001 })),
      [],
    );
    assert.deepEqual(
      formatDifferences(probe({ fps: 30 }), probe({ fps: 29.97 })),
      ["frame rate (30 vs 29.97 fps)"],
    );
  });

  test("names each audio difference and the number of tracks", () => {
    assert.deepEqual(
      formatDifferences(
        probe(),
        probe({}, [track(44100, 1, "mp3"), track(48000, 2)]),
      ),
      [
        "audio codec (aac vs mp3)",
        "sample rate (48000 Hz vs 44100 Hz)",
        "channels (2 vs 1)",
        "audio tracks (1 vs 2)",
      ],
    );
  });

  test("what is not known does not differ", () => {
    assert.deepEqual(
      formatDifferences(probe({ fps: null }), probe({ fps: 25 })),
      [],
    );
  });
});
