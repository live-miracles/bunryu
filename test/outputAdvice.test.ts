// Advice about how an output or pipeline is configured (public/ts/core/output-advice.ts).
// The card tests (outputCardWarnings.test.ts) check how it is shown; these check what it says.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  adviceByOutput,
  duplicateDestinations,
  outputAdvice,
  refLabel,
  restreamAdvice,
  restreamLoops,
} from "../public/ts/core/output-advice.ts";
import type {
  InputHealth,
  OutputView,
  PipelineView,
} from "../public/ts/types.ts";

// The fixtures carry only the fields the advice rules read, so each factory casts once.
const out = (
  id: string,
  name: string,
  url: string,
  over: Partial<OutputView> = {},
) =>
  ({
    id,
    name,
    url,
    desiredState: "running",
    videoEncoding: "copy",
    audioEncoding: "copy",
    ...over,
  }) as OutputView;
const pipeline = (id: number, name: string, outs: OutputView[]) =>
  ({
    id: String(id),
    name,
    outs,
  }) as PipelineView;

// A pipeline without backup whose input has this type and this probe result.
const feeds = (type: "srt" | "rtmp", input: object) =>
  ({
    input,
    mainType: type,
    backupType: type,
    backup: false,
    onAir: "main",
  }) as PipelineView;
const rtmpHealth = { connected: true, audioTracks: [{}] } as InputHealth;
const rtmpInput = feeds("rtmp", rtmpHealth);
const srtInput = (tracks = 2) =>
  feeds("srt", {
    connected: true,
    audioTracks: Array.from({ length: tracks }, () => ({})),
  });
const offline = { connected: false, audioTracks: [] };

describe("refLabel", () => {
  test("names the output after its pipeline, or just the pipeline", () => {
    assert.equal(
      refLabel({ pipelineName: "Hindi", outputName: "YouTube" }),
      "Hindi → YouTube",
    );
    assert.equal(refLabel({ pipelineName: "Hindi" }), "Hindi");
  });
});

describe("duplicateDestinations", () => {
  test("lists every output that shares a URL, across pipelines, and nothing else", () => {
    const shared = "rtmp://a.example/live/key";
    const dups = duplicateDestinations([
      pipeline(1, "Hindi", [
        out("1-1", "YT", shared),
        out("1-2", "FB", "rtmp://b/x"),
      ]),
      pipeline(2, "Tamil", [
        out("2-1", "YT", shared),
        out("2-2", "Other", "rtmp://c/y"),
      ]),
    ]);
    assert.deepEqual([...dups.keys()], [shared]);
    assert.deepEqual(dups.get(shared), [
      { pipelineName: "Hindi", outputName: "YT", outputId: "1-1" },
      { pipelineName: "Tamil", outputName: "YT", outputId: "2-1" },
    ]);
  });

  test("a URL used once, or an output with no URL, is not a duplicate", () => {
    const dups = duplicateDestinations([
      pipeline(1, "Hindi", [
        out("1-1", "A", "rtmp://a/x"),
        out("1-2", "B", ""),
        out("1-3", "C", ""),
      ]),
    ]);
    assert.equal(dups.size, 0);
  });
});

describe("outputAdvice", () => {
  const none: ReturnType<typeof duplicateDestinations> = new Map();

  test("a plain copy output on a matching input has none", () => {
    assert.deepEqual(
      outputAdvice(out("1-1", "YT", "rtmp://a/x"), rtmpInput, none),
      [],
    );
    assert.deepEqual(
      outputAdvice(out("1-1", "YT", "srt://a:1"), srtInput(), none),
      [],
    );
  });

  test("names the other outputs with the same destination, never the output itself", () => {
    const url = "rtmp://a/x";
    const dups = duplicateDestinations([
      pipeline(1, "Hindi", [out("1-1", "YT", url)]),
      pipeline(2, "Tamil", [out("2-1", "FB", url), out("2-2", "Again", url)]),
    ]);
    const first = outputAdvice(out("1-1", "YT", url), rtmpInput, dups);
    assert.deepEqual(first, ["Same destination as Tamil → FB, Tamil → Again"]);
    assert.deepEqual(outputAdvice(out("2-1", "FB", url), rtmpInput, dups), [
      "Same destination as Hindi → YT, Tamil → Again",
    ]);
  });

  test("RTMP input: a track selection it cannot have, and Track 1 costing CPU", () => {
    const other = outputAdvice(
      out("1-1", "YT", "rtmp://a/x", { audioEncoding: "1" }),
      rtmpInput,
      none,
    );
    assert.deepEqual(other, [
      "RTMP input only has one audio track — use copy or Track 1, not a different track selection.",
    ]);
    const track1 = outputAdvice(
      out("1-1", "YT", "rtmp://a/x", { audioEncoding: "0" }),
      rtmpInput,
      none,
    );
    assert.equal(track1.length, 1);
    assert.match(
      track1[0],
      /^Track 1 re-encodes the audio, which costs extra CPU/,
    );
    // To an SRT destination Track 1 is not advised against.
    assert.deepEqual(
      outputAdvice(
        out("1-1", "S", "srt://a:1", { audioEncoding: "0" }),
        rtmpInput,
        none,
      ),
      [],
    );
  });

  test("SRT input to an RTMP output copying the audio", () => {
    const copy = outputAdvice(out("1-1", "YT", "rtmp://a/x"), srtInput(), none);
    assert.equal(copy.length, 1);
    assert.match(copy[0], /^SRT-to-RTMP output should not use copy audio/);
    assert.deepEqual(
      outputAdvice(
        out("1-1", "YT", "rtmp://a/x", { audioEncoding: "1" }),
        srtInput(),
        none,
      ),
      [],
    );
  });

  test("an audio track with no data stops an SRT output that copies the audio", () => {
    const input = feeds("srt", {
      connected: true,
      audioTracks: [48000, 0, 0].map((sampleRate) => ({ sampleRate })),
    });
    const advice = (url: string, audioEncoding: string) =>
      outputAdvice(out("1-1", "YT", url, { audioEncoding }), input, none);
    assert.deepEqual(advice("srt://a:1", "copy"), [
      "Input audio tracks 2, 3 have no data, so copy cannot start: fix it on the encoder or select a track instead.",
    ]);
    assert.deepEqual(advice("srt://a:1", "0"), []);
    assert.doesNotMatch(advice("rtmp://a/x", "copy").join(), /no data/);
  });

  test("an SRT input with fewer audio tracks than the output selects", () => {
    const advice = outputAdvice(
      out("1-1", "YT", "rtmp://a/x", { audioEncoding: "1,3" }),
      srtInput(2),
      none,
    );
    assert.deepEqual(advice, [
      "Output selects track 4, but the input only has 2 audio tracks.",
    ]);
    const one = outputAdvice(
      out("1-1", "YT", "rtmp://a/x", { audioEncoding: "2" }),
      srtInput(1),
      none,
    );
    assert.deepEqual(one, [
      "Output selects track 3, but the input only has 1 audio track.",
    ]);
  });

  test("a channel the selected track does not have, on either input protocol", () => {
    const withChannels = (type: "srt" | "rtmp", ...channels: number[]) =>
      feeds(type, {
        connected: true,
        audioTracks: channels.map((n) => ({ channels: n })),
      });
    const advice = (audioEncoding: string, input: PipelineView) =>
      outputAdvice(
        out("1-1", "YT", "rtmp://a/x", { audioEncoding }),
        input,
        none,
      );
    assert.deepEqual(advice("0c1", withChannels("rtmp", 1)), [
      "Output selects channel 2, but Track 1 only has 1 channel, so its audio is silent.",
    ]);
    assert.deepEqual(advice("1c2", withChannels("srt", 6, 2)), [
      "Output selects channel 3, but Track 2 only has 2 channels, so its audio is silent.",
    ]);
    // One it has needs the re-encode, so there is no advice to use copy either.
    assert.deepEqual(advice("0c1", withChannels("rtmp", 2)), []);
    // Unknown channel count.
    assert.deepEqual(advice("0c1", withChannels("rtmp", 0)), []);
    assert.deepEqual(advice("2c0", withChannels("srt", 2, 2)), [
      "Output selects track 3, but the input only has 2 audio tracks.",
    ]);
  });

  test("what follows from the input type shows before an encoder connects", () => {
    const advice = (type: "srt" | "rtmp", audioEncoding: string) =>
      outputAdvice(
        out("1-1", "YT", "rtmp://a/x", { audioEncoding }),
        feeds(type, offline),
        none,
      ).join();
    assert.match(advice("srt", "copy"), /^SRT-to-RTMP output should not/);
    assert.match(advice("rtmp", "0"), /^Track 1 re-encodes/);
    assert.match(advice("rtmp", "1"), /^RTMP input only has one audio track/);
    assert.equal(advice("rtmp", "copy"), "");
  });

  test("nothing about the tracks until an input is connected, or for an output with no URL", () => {
    const stale = {
      connected: false,
      audioTracks: [{ channels: 1, sampleRate: 0 }],
    };
    for (const [url, audioEncoding] of [
      ["srt://a:1", "copy"],
      ["rtmp://a/x", "3"],
      ["rtmp://a/x", "0c1"],
    ]) {
      assert.deepEqual(
        outputAdvice(
          out("1-1", "YT", url, { audioEncoding }),
          feeds("srt", stale),
          none,
        ),
        [],
        `${url} ${audioEncoding}`,
      );
    }
    assert.deepEqual(
      outputAdvice(
        out("1-1", "YT", "", { audioEncoding: "1" }),
        rtmpInput,
        none,
      ),
      [],
    );
  });

  test("with backup on, both inputs' types are advised for, naming the input when they differ", () => {
    const mixed = (onAir: "main" | "backup") =>
      ({
        ...feeds("srt", offline),
        backupType: "rtmp",
        backup: true,
        onAir,
      }) as PipelineView;
    const advice = (onAir: "main" | "backup", audioEncoding: string) =>
      outputAdvice(
        out("1-1", "YT", "rtmp://a/x", { audioEncoding }),
        mixed(onAir),
        none,
      );
    for (const onAir of ["main", "backup"] as const) {
      assert.deepEqual(advice(onAir, "1"), [
        "Backup input is RTMP, which has only one audio track — use copy or Track 1, not a different track selection.",
      ]);
      assert.deepEqual(advice(onAir, "copy"), [
        "Main input is SRT, so this RTMP output should not use copy audio — it can cause audio jitter; select a track instead.",
      ]);
      // Track 1 is what the SRT input needs, so it is not advised against.
      assert.deepEqual(advice(onAir, "0"), []);
    }
    // Without backup the other input's type says nothing.
    assert.deepEqual(
      outputAdvice(
        out("1-1", "YT", "rtmp://a/x", { audioEncoding: "1" }),
        { ...feeds("srt", offline), backupType: "rtmp" } as PipelineView,
        none,
      ),
      [],
    );
  });

  test("the same-destination line comes first, then the audio advice", () => {
    const url = "rtmp://a/x";
    const dups = duplicateDestinations([
      pipeline(1, "Hindi", [
        out("1-1", "YT", url, { audioEncoding: "0" }),
        out("1-2", "FB", url),
      ]),
    ]);
    const advice = outputAdvice(
      out("1-1", "YT", url, { audioEncoding: "0" }),
      rtmpInput,
      dups,
    );
    assert.equal(advice.length, 2);
    assert.match(advice[0], /^Same destination as Hindi → FB$/);
    assert.match(advice[1], /^Track 1 re-encodes/);
  });
});

describe("an output stopped after repeated failed attempts", () => {
  const none: ReturnType<typeof duplicateDestinations> = new Map();
  const stopped = (lastError: string | null, lastErrorAt: number | null = 1) =>
    out("1-1", "YT", "rtmp://a/x", {
      desiredState: "stopped",
      lastError,
      lastErrorAt,
    });

  test("is one line: the count, what to do, then the last error", () => {
    const advice = outputAdvice(
      stopped(
        "1\nStopped after 5 failed attempts. Last error: Connection refused",
      ),
      rtmpInput,
      none,
    );
    assert.equal(advice.length, 1);
    assert.equal(
      advice[0],
      "Stopped after 5 failed attempts. Check the link and stream key, update the output, then start it again. Last error: Connection refused",
    );
  });

  test("does not need the input: it is about the destination", () => {
    const advice = outputAdvice(
      stopped("Stopped after 22 failed attempts"),
      feeds("rtmp", offline),
      none,
    );
    assert.equal(
      advice[0],
      "Stopped after 22 failed attempts. Check the link and stream key, update the output, then start it again.",
    );
  });

  test("a plain stop, or a running output with an error, gets none", () => {
    assert.deepEqual(outputAdvice(stopped(null, null), rtmpInput, none), []);
    assert.deepEqual(outputAdvice(stopped("boom", null), rtmpInput, none), []);
    const running = out("1-1", "YT", "rtmp://a/x", {
      desiredState: "running",
      lastError: "Stopped after 5 failed attempts",
      lastErrorAt: 1,
    });
    assert.deepEqual(outputAdvice(running, rtmpInput, none), []);
  });

  test("a message without a count still gets the advice, with the message as the error", () => {
    const advice = outputAdvice(stopped("something else"), rtmpInput, none);
    assert.match(
      advice[0],
      /^Stopped after repeated failures\. Check the link and stream key/,
    );
    assert.match(advice[0], / Last error: something else$/);
  });
});

describe("restreamLoops", () => {
  // A pipeline with the publish URLs the dashboard knows for its key.
  const withKey = (
    id: number,
    name: string,
    key: string,
    outs: OutputView[],
    type: "srt" | "rtmp" = "rtmp",
  ): PipelineView => ({
    ...pipeline(id, name, outs),
    streamKey: key,
    mainType: type,
    backupType: type,
    rtmpPublishUrl: `rtmp://live.example.com/live/${key}`,
    srtPublishUrl: `srt://live.example.com:10081?streamid=${key}`,
    rtmpPublishUrlLocal: `rtmp://127.0.0.1:1935/live/${key}`,
    srtPublishUrlLocal: `srt://127.0.0.1:10081?streamid=${key}`,
  });
  const typeOf = (url: string) => (url.startsWith("srt:") ? "srt" : "rtmp");
  const toKey = (key: string) => `rtmp://127.0.0.1:1935/live/${key}`;

  test("an output that publishes into its own pipeline loops, however the URL is spelled", () => {
    for (const url of [
      toKey("kA"),
      "rtmp://live.example.com/live/kA",
      "srt://127.0.0.1:10081?streamid=kA",
      "srt://live.example.com:10081?streamid=kA",
    ]) {
      const a = withKey(1, "A", "kA", [out("1-1", "Loop", url)], typeOf(url));
      const loops = restreamLoops([a]);
      assert.match(
        loops.get("1-1") ?? "",
        /^Loops back into this pipeline's own input/,
        url,
      );
    }
  });

  test("localhost and 127.0.0.1 are the same address, and SRT options after the stream id do not matter", () => {
    for (const url of [
      "rtmp://localhost:1935/live/kA",
      "rtmp://127.0.0.1:1935/live/kA",
      "rtmps://live.example.com/live/kA",
      "srt://localhost:10081?streamid=kA&passphrase=x&pbkeylen=16",
      "srt://127.0.0.1:10081?latency=200&streamid=kA",
    ]) {
      const a = withKey(1, "A", "kA", [out("1-1", "Loop", url)], typeOf(url));
      assert.equal(restreamLoops([a]).size, 1, url);
    }
  });

  test("a destination on another host or port, or another key, is not this server", () => {
    for (const url of [
      "rtmp://other.example.com:1935/live/kA",
      "rtmp://127.0.0.1:9999/live/kA",
      "rtmp://127.0.0.1:1935/live/not-a-pipeline-key",
      "srt://127.0.0.1:10081?streamid=live/kA",
      "srt://other.example.com:10081?streamid=kA",
      "srt://127.0.0.1:10081?streamid=#!::r=live/kA,m=publish",
    ]) {
      const a = withKey(1, "A", "kA", [out("1-1", "Out", url)]);
      assert.equal(restreamLoops([a]).size, 0, url);
    }
  });

  test("an output of another pipeline restreaming into this one does not", () => {
    const a = withKey(1, "A", "kA", [out("1-1", "A to B", toKey("kB"))]);
    const b = withKey(2, "B", "kB", []);
    assert.equal(restreamLoops([a, b]).size, 0);
  });

  test("a loop through another pipeline marks both outputs of the circle, naming the other pipeline", () => {
    const a = withKey(1, "A", "kA", [out("1-1", "A to B", toKey("kB"))]);
    const b = withKey(2, "B", "kB", [out("2-1", "B to A", toKey("kA"))]);
    const loops = restreamLoops([a, b]);
    assert.equal(
      loops.get("1-1"),
      'Loops back into this pipeline\'s input through "B", so it cannot work',
    );
    assert.equal(
      loops.get("2-1"),
      'Loops back into this pipeline\'s input through "A", so it cannot work',
    );
  });

  test("follows a longer chain, and ignores outputs that go elsewhere", () => {
    const a = withKey(1, "A", "kA", [
      out("1-1", "A to B", toKey("kB")),
      out("1-2", "YT", "rtmp://a.rtmp.youtube.com/live2/k"),
    ]);
    const b = withKey(2, "B", "kB", [out("2-1", "B to C", toKey("kC"))]);
    const c = withKey(3, "C", "kC", [out("3-1", "C to A", toKey("kA"))]);
    const loops = restreamLoops([a, b, c]);
    assert.deepEqual([...loops.keys()].sort(), ["1-1", "2-1", "3-1"]);
  });

  test("a loop is advice on the output, and nothing is said without one", () => {
    const a = withKey(1, "A", "kA", [out("1-1", "Loop", toKey("kA"))]);
    const loops = restreamLoops([a]);
    const o = a.outs[0];
    assert.deepEqual(outputAdvice(o, rtmpInput, new Map(), loops), [
      loops.get("1-1"),
    ]);
    assert.deepEqual(outputAdvice(o, rtmpInput, new Map()), []);
  });
});

describe("restreamAdvice", () => {
  const withKey = (
    id: number,
    name: string,
    key: string,
    backup: boolean,
    outs: OutputView[],
  ): PipelineView =>
    ({
      ...pipeline(id, name, outs),
      streamKey: key,
      input: rtmpHealth,
      backup,
      mainType: "rtmp",
      backupType: "rtmp",
      rtmpPublishUrl: `rtmp://live.example.com/live/${key}`,
      srtPublishUrl: `srt://live.example.com:10081?streamid=${key}`,
      rtmpPublishUrlLocal: `rtmp://127.0.0.1:1935/live/${key}`,
      srtPublishUrlLocal: `srt://127.0.0.1:10081?streamid=${key}`,
    }) as PipelineView;
  const at = (key: string) => `rtmp://127.0.0.1:1935/live/${key}`;

  test("an output on another backup pipeline's Switcher name is told it competes for it, over RTMP and SRT", () => {
    const show = withKey(2, "Show", "kB", true, []);
    const feed = withKey(1, "Feed", "kA", false, [
      out("1-1", "Rtmp", at("swch_kB")),
      out("1-2", "Srt", "srt://127.0.0.1:10081?streamid=swch_kB"),
    ]);
    const advice = restreamAdvice([feed, show]);
    assert.deepEqual([...advice.keys()], ["1-1", "1-2"]);
    assert.match(advice.get("1-1") ?? "", /"Show".*Switcher.*competes/);
    assert.ok(adviceByOutput([feed, show]).get("1-1")?.length);
  });

  test("a plain key, an input, a pipeline without backup, its own pipeline and another server get none", () => {
    const show = withKey(2, "Show", "kB", true, [
      out("2-1", "Own", at("swch_kB")),
    ]);
    const plain = withKey(3, "Plain", "kC", false, []);
    const feed = withKey(1, "Feed", "kA", false, [
      out("1-1", "Main", at("kB")),
      out("1-2", "Backup", at("back_kB")),
      out("1-3", "Off", at("swch_kC")),
      out("1-4", "Elsewhere", "rtmp://other.example.net/live/swch_kB"),
    ]);
    assert.equal(restreamAdvice([feed, show, plain]).size, 0);
  });

  test("an output over the protocol that the target input does not read is told it is ignored there", () => {
    const show = {
      ...withKey(2, "Show", "kB", true, []),
      backupType: "srt" as const,
    };
    const plain = withKey(3, "Plain", "kC", false, []);
    const srt = (key: string) => `srt://127.0.0.1:10081?streamid=${key}`;
    const feed = withKey(1, "Feed", "kA", false, [
      out("1-1", "Main", at("kB")),
      out("1-2", "Main srt", srt("kB")),
      out("1-3", "Backup", at("back_kB")),
      out("1-4", "Backup srt", srt("back_kB")),
      out("1-5", "Plain srt", srt("kC")),
    ]);
    const advice = restreamAdvice([feed, show, plain]);
    assert.deepEqual([...advice.keys()], ["1-2", "1-3", "1-5"]);
    assert.match(
      advice.get("1-3") ?? "",
      /over RTMP, but the Backup input of "Show" is set to SRT/,
    );
    assert.match(
      advice.get("1-5") ?? "",
      /over SRT, but the input of "Plain" is set to RTMP/,
    );
  });

  test("a circle that an input does not read is not a loop: the output is told of the protocol instead", () => {
    const srt = (key: string) => `srt://127.0.0.1:10081?streamid=${key}`;
    const own = withKey(1, "A", "kA", false, [out("1-1", "Own", srt("kA"))]);
    assert.equal(restreamLoops([own]).size, 0);
    assert.match(
      restreamAdvice([own]).get("1-1") ?? "",
      /over SRT, but the input of "A" is set to RTMP/,
    );

    const a = withKey(1, "A", "kA", false, [out("1-1", "A to B", at("kB"))]);
    const b = withKey(2, "B", "kB", false, [out("2-1", "B to A", srt("kA"))]);
    assert.equal(restreamLoops([a, b]).size, 0);
    assert.deepEqual([...restreamAdvice([a, b]).keys()], ["2-1"]);
  });

  test("an address that is unlikely to be meant gets a line, and an ordinary one none", () => {
    const lineFor = (url: string) =>
      restreamAdvice([
        withKey(1, "A", "kA", false, [out("1-1", "Out", url)]),
      ]).get("1-1") ?? "";
    for (const url of [
      "rtmp://localhost:1985/live/k",
      "rtmp://127.0.0.1:10081/live/k",
      "rtmp://a@b@127.0.0.1:8080/live/k",
      "rtmp://:8080/live/k",
      "rtmps://[::1]/live/k",
      "srt://0.0.0.0:9000",
      "srt://127.0.0.1:1935?streamid=k",
    ])
      assert.match(lineFor(url), /^Points to this server itself/, url);
    for (const url of [
      "rtmp://127.0.0.1:1935/internal/r1_720p_a0",
      "rtmp://localhost/internal/x",
      "rtmp://live.example.com/internal/x",
    ])
      assert.match(lineFor(url), /internal app/, url);
    for (const url of ["rtmp://169.254.10.20/live/k", "srt://[fe80::1]:9000"])
      assert.match(lineFor(url), /link-local/, url);
    for (const url of [
      "rtmp://192.168.1.50:1935/live/k",
      "rtmps://a.rtmps.example.com/internal/k",
      "rtmp://127.0.0.1:1935/live/other",
      "srt://10.0.0.7:9000?mode=caller",
      "srt://0.0.0.0:9000?mode=listener",
      "srt://:9000?latency=200&mode=listener",
    ])
      assert.equal(lineFor(url), "", url);
  });

  test("an output into its own pipeline's input or Switcher name counts for a loop", () => {
    for (const name of ["kA", "back_kA", "swch_kA"]) {
      const a = withKey(1, "A", "kA", true, [out("1-1", "Loop", at(name))]);
      assert.match(restreamLoops([a]).get("1-1") ?? "", /^Loops back/, name);
    }
  });
});
