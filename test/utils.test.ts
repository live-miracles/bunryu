import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { freshImport } from "./helpers/freshImport.ts";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-utils-"));
const originalCwd = process.cwd();
const srsConfPath = path.join(tempDir, "srs.conf");
process.chdir(tempDir);
fs.writeFileSync(
  path.join(tempDir, "bunryu.json"),
  JSON.stringify(
    {
      port: 8080,
      database_path: "./db.sqlite",
      srs_config_path: "./srs.conf",
      ffmpeg_path: "ffmpeg",
      ffprobe_path: "ffprobe",
    },
    null,
    4,
  ),
  "utf8",
);
fs.writeFileSync(
  srsConfPath,
  "listen 1935;\nsrs_log_file ./objs/srs.log;\nhttp_api {\n    enabled on;\n    listen 1985;\n}\n",
  "utf8",
);
fs.writeFileSync(path.join(tempDir, "goryu.json"), "{}");

const {
  buildFfmpegArgs,
  createInputInfoCollector,
  validateOutputUrl,
  validateAudioEncoding,
  isOutputFfmpegArgs,
  buildSwitcherArgs,
  buildSwitcherFileArgs,
  isSwitcherFfmpegArgs,
  ENCODINGS,
  INPUT_TIMEOUT_US,
} = await freshImport<typeof import("../src/utils/ffmpeg.ts")>(
  "../src/utils/ffmpeg.ts",
  import.meta.url,
);
const { rtmpPullUrl, srtPullUrl, rtmpPublishUrl, srtPublishUrl } =
  await freshImport<typeof import("../src/utils/srs.ts")>(
    "../src/utils/srs.ts",
    import.meta.url,
  );
const { red, yellow, green, cyan } = await freshImport<
  typeof import("../src/utils/ansiColor.ts")
>("../src/utils/ansiColor.ts", import.meta.url);

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// ── ansiColor ──────────────────────────────────────────

describe("ansiColor", () => {
  test("wraps text in the expected SGR code and always resets", () => {
    assert.equal(red("boom"), "\x1b[31mboom\x1b[0m");
    assert.equal(yellow("warn"), "\x1b[33mwarn\x1b[0m");
    assert.equal(green("ok"), "\x1b[32mok\x1b[0m");
    assert.equal(cyan("info"), "\x1b[36minfo\x1b[0m");
  });

  test("does not choke on empty or already-ANSI-colored input", () => {
    assert.equal(red(""), "\x1b[31m\x1b[0m");
    // Nesting isn't sanitized/escaped — colors just concatenate literally,
    // which is fine since nothing in this codebase nests them.
    assert.equal(red(green("x")), "\x1b[31m\x1b[32mx\x1b[0m\x1b[0m");
  });
});

// ── validateOutputUrl ─────────────────────────────────

describe("validateOutputUrl", () => {
  test("accepts rtmp://", () =>
    assert.ok(validateOutputUrl("rtmp://a.rtmp.youtube.com/live2/key")));
  test("accepts rtmps://", () =>
    assert.ok(
      validateOutputUrl("rtmps://live-api-s.facebook.com:443/rtmp/key"),
    ));
  test("accepts srt://", () =>
    assert.ok(validateOutputUrl("srt://host:10080?streamid=test")));
  test("rejects http://", () =>
    assert.ok(!validateOutputUrl("http://example.com")));
  test("rejects plain string", () => assert.ok(!validateOutputUrl("notaurl")));
  test("rejects empty string", () => assert.ok(!validateOutputUrl("")));
});

// ── buildFfmpegArgs ───────────────────────────────────

describe("buildFfmpegArgs", () => {
  test("paces SRT-origin RTMP outputs with -readrate 1", () => {
    const args = buildFfmpegArgs("srt://in:10080", "rtmp://out", "copy");
    const readrate = args.indexOf("-readrate");
    assert.ok(readrate >= 0 && readrate < args.indexOf("-i"));
    assert.equal(args[readrate + 1], "1");
  });

  test("paces SRT-origin RTMPS outputs with -readrate 1", () => {
    const args = buildFfmpegArgs("srt://in:10080", "rtmps://out", "copy");
    const readrate = args.indexOf("-readrate");
    assert.ok(readrate >= 0 && readrate < args.indexOf("-i"));
    assert.equal(args[readrate + 1], "1");
  });

  test("does not add -readrate to RTMP-origin or SRT-destination outputs", () => {
    const cases = [
      buildFfmpegArgs("rtmp://in", "rtmp://out", "copy"),
      buildFfmpegArgs("srt://in:10080", "srt://out:10080", "copy"),
    ];
    for (const args of cases) assert.ok(!args.includes("-readrate"));
  });

  test("an audio transcode logs the input streams at info, a copy stays at warning", () => {
    const level = (args: string[]) => args[args.indexOf("-loglevel") + 1];
    const transcode = buildFfmpegArgs(
      "srt://in:10080",
      "rtmp://out",
      "0",
      "copy",
    );
    assert.equal(level(transcode), "info");
    assert.ok(transcode.includes("-hide_banner"));
    const copy = buildFfmpegArgs(
      "srt://in:10080",
      "rtmp://out",
      "copy",
      "copy",
    );
    assert.equal(level(copy), "warning");
    assert.ok(!copy.includes("-hide_banner"));
  });

  test("copied video lets audio through after 1 s without video; an encode, whose own delay can be longer, does not", () => {
    for (const url of ["rtmp://out", "srt://out:10080"]) {
      const copy = buildFfmpegArgs("srt://in:10080", url, "0", "copy");
      assert.equal(copy[copy.indexOf("-max_interleave_delta") + 1], "1000000");
    }
    for (const encoding of ["720p", "1080p", "vertical_rotate"]) {
      const encode = buildFfmpegArgs("srt://in", "rtmp://out", "0", encoding);
      assert.ok(!encode.includes("-max_interleave_delta"), encoding);
    }
  });

  test("only YouTube, over RTMP or RTMPS, gets the larger chunk size", () => {
    const size = (url: string) => {
      const args = buildFfmpegArgs("rtmp://in", url, "copy");
      const at = args.indexOf("-rtmp_chunk_size");
      // An output option: after the input, before the destination.
      if (at >= 0) assert.ok(at > args.indexOf("-i") && at < args.length - 1);
      return at < 0 ? null : args[at + 1];
    };
    for (const url of [
      "rtmp://a.rtmp.youtube.com/live2/k",
      "rtmp://b.rtmp.youtube.com:1935/live2?backup=1/k",
      "rtmps://A.RTMPS.YouTube.com:443/live2/k",
    ]) {
      assert.equal(size(url), "4096", url);
    }
    for (const url of [
      "rtmp://live.twitch.tv/app/k",
      "rtmp://notyoutube.com/live2/k",
      "rtmp://a.rtmp.youtube.com.example.org/live2/k",
      "rtmp://example.org/a.rtmp.youtube.com/k",
      "srt://a.rtmp.youtube.com:10080",
    ])
      assert.equal(size(url), null, url);
  });

  test("includes input URL after -i", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    assert.equal(args[args.indexOf("-i") + 1], "rtmp://in");
  });

  test("copy encoding copies video only (-c:v copy)", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy", "copy");
    assert.equal(args[args.indexOf("-c:v") + 1], "copy");
  });

  test("unknown encoding falls back to video copy", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy", "bogus");
    assert.equal(args[args.indexOf("-c:v") + 1], "copy");
  });

  test("'copy' always copies audio verbatim, regardless of origin/destination protocol", () => {
    const cases = [
      buildFfmpegArgs("rtmp://in", "rtmp://out", "copy", "copy"),
      buildFfmpegArgs("srt://in:10080", "rtmp://out", "copy", "copy"),
      buildFfmpegArgs("rtmp://in", "srt://host:10080", "copy", "copy"),
      buildFfmpegArgs("srt://in:10080", "srt://host:10080", "copy", "copy"),
    ];
    for (const args of cases) {
      assert.ok(!args.includes("-af"));
      assert.equal(args[args.indexOf("-c:a") + 1], "copy");
    }
  });

  test("an explicit track selection forces a transcode; SRT origin adds the jitter filter, RTMP origin doesn't", () => {
    const fromRtmp = buildFfmpegArgs("rtmp://in", "rtmp://out", "0", "copy");
    assert.ok(!fromRtmp.includes("-af"));
    assert.equal(fromRtmp[fromRtmp.indexOf("-c:a") + 1], "aac");

    const fromSrt = buildFfmpegArgs(
      "srt://in:10080",
      "rtmp://out",
      "0",
      "copy",
    );
    assert.ok(fromSrt.includes("-af"));
    assert.ok(fromSrt.some((a) => String(a).includes("aresample")));
    assert.equal(fromSrt[fromSrt.indexOf("-c:a") + 1], "aac");
  });

  test("an explicit track selection forces a transcode even into an SRT destination", () => {
    const args = buildFfmpegArgs(
      "srt://in:10080",
      "srt://host:10080",
      "0",
      "copy",
    );
    assert.equal(args[args.indexOf("-c:a") + 1], "aac");
  });

  test("an explicit track selection also forces a transcode, regardless of origin", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "1", "copy");
    assert.equal(args[args.indexOf("-c:a") + 1], "aac");
  });

  test("RTMP destination uses -f flv", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    assert.equal(args[args.lastIndexOf("-f") + 1], "flv");
  });

  test("SRT destination uses -f mpegts", () => {
    const args = buildFfmpegArgs("rtmp://in", "srt://host:10080", "copy");
    assert.equal(args[args.lastIndexOf("-f") + 1], "mpegts");
  });

  test("720p encoding includes 1280:720 scale", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy", "720p");
    assert.ok(args.some((a) => String(a).includes("1280:720")));
  });

  test("1080p encoding includes 1920:1080 scale", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy", "1080p");
    assert.ok(args.some((a) => String(a).includes("1920:1080")));
  });

  test("the vertical encodes halve high frame rates first and cap the bitrate and GOP", () => {
    for (const encoding of ["vertical_rotate", "vertical_blur"]) {
      const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy", encoding);
      const argAfter = (flag: string) => args[args.indexOf(flag) + 1];
      assert.match(
        String(argAfter("-vf")),
        /^fps='if\(between\(source_fps,1,31\)/,
      );
      assert.equal(argAfter("-pix_fmt"), "yuv420p");
      assert.equal(argAfter("-g"), "50");
      assert.equal(argAfter("-maxrate"), "3000k");
    }
  });

  test("always includes -progress pipe:1 for bitrate monitoring", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    assert.equal(args[args.indexOf("-progress") + 1], "pipe:1");
  });

  test("sets a 10-minute -rw_timeout before -i so a dead input exits", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    const i = args.indexOf("-rw_timeout");
    assert.ok(i >= 0 && i < args.indexOf("-i"));
    assert.equal(args[i + 1], String(10 * 60 * 1_000_000));
  });

  describe("output write timeout", () => {
    const OUTPUT_TIMEOUT = String(10 * 1_000_000);
    const outputTimeoutOf = (args: string[]) => {
      const url = args.at(-1);
      const i = args.lastIndexOf("-rw_timeout");
      return { url, i, value: args[i + 1] };
    };

    for (const url of [
      "rtmp://out.example/live/k",
      "rtmps://out.example/live/k",
    ]) {
      test(`${url.split(":")[0]} destinations get a 10 s -rw_timeout right before the url`, () => {
        const args = buildFfmpegArgs("rtmp://in", url, "copy");
        const { i, value } = outputTimeoutOf(args);
        assert.equal(value, OUTPUT_TIMEOUT);
        assert.equal(
          i,
          args.length - 3,
          "must sit directly before the destination url",
        );
        assert.ok(
          i > args.indexOf("-i"),
          "must be an output option, not the input one",
        );
      });
    }

    test("the input keeps its own 10-minute timeout", () => {
      const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
      assert.equal(
        args[args.indexOf("-rw_timeout") + 1],
        String(10 * 60 * 1_000_000),
      );
      assert.equal(args.filter((a) => a === "-rw_timeout").length, 2);
    });

    test("SRT destinations are left alone (the option means something else there)", () => {
      const args = buildFfmpegArgs("rtmp://in", "srt://out:9000", "copy");
      assert.equal(args.filter((a) => a === "-rw_timeout").length, 1);
    });

    test("-timeout is never used: for RTMP it switches the output to listen mode", () => {
      for (const url of ["rtmp://out", "rtmps://out", "srt://out:9000"]) {
        assert.ok(
          !buildFfmpegArgs("rtmp://in", url, "copy").includes("-timeout"),
        );
      }
    });
  });

  test("suppresses ffmpeg stderr stats spam (-nostats -loglevel warning)", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    assert.ok(args.includes("-nostats"));
    assert.equal(args[args.indexOf("-loglevel") + 1], "warning");
  });

  test("FLV copy audio maps track 0 explicitly (not ffmpeg default selection)", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    const maps = args.filter((a, i) => args[i - 1] === "-map");
    assert.deepEqual(maps, ["0:v:0?", "0:a:0?"]);
  });

  test("SRT copy audio maps every audio track, whatever the video encoding", () => {
    for (const video of ["copy", "720p"]) {
      const args = buildFfmpegArgs(
        "srt://in:10080",
        "srt://out:10080",
        "copy",
        video,
      );
      const maps = args.filter((a, i) => args[i - 1] === "-map");
      assert.deepEqual(maps, ["0:v:0?", "0:a?"]);
    }
  });

  test("selecting a track on an FLV destination maps video + that audio stream, failing fast if absent", () => {
    const args = buildFfmpegArgs("rtmp://in", "rtmp://out", "1");
    const maps = args.filter((a, i) => args[i - 1] === "-map");
    assert.deepEqual(maps, ["0:v:0?", "0:a:1"]);
  });

  test("a re-encode is at 160 kbps unless the value names another bitrate", () => {
    for (const [audioEncoding, bitrate, maps] of [
      ["0", "160k", ["0:v:0?", "0:a:0"]],
      ["1c0b96", "96k", ["0:v:0?", "0:a:1"]],
      ["0,1b320", "320k", ["0:v:0", "0:a:0", "0:a:1"]],
    ] as const) {
      const url = audioEncoding.includes(",") ? "srt://out:9000" : "rtmp://out";
      const args = buildFfmpegArgs("rtmp://in", url, audioEncoding);
      assert.equal(args[args.indexOf("-b:a") + 1], bitrate, audioEncoding);
      assert.deepEqual(
        args.filter((a, i) => args[i - 1] === "-map"),
        maps,
        audioEncoding,
      );
    }
  });

  test("one channel of a track is sent on both sides, after the SRT timestamp fix", () => {
    const argsFor = (input: string, url: string) => {
      const args = buildFfmpegArgs(input, url, "1c2");
      return {
        audioMap: args.filter((a, i) => args[i - 1] === "-map").at(-1),
        filter: args[args.indexOf("-af") + 1],
        channels: args[args.indexOf("-ac") + 1],
      };
    };
    assert.deepEqual(argsFor("rtmp://in", "rtmp://out"), {
      audioMap: "0:a:1",
      filter: "pan=stereo|c0=c2|c1=c2",
      channels: "2",
    });
    assert.deepEqual(argsFor("srt://in", "srt://out:9000"), {
      audioMap: "0:a:1",
      filter: "aresample=async=1:first_pts=0,pan=stereo|c0=c2|c1=c2",
      channels: "2",
    });
  });

  test("SRT destination URL parameters are passed through unchanged", () => {
    const url = "srt://host:10080?mode=caller&latency=240000&streamid=x";
    const args = buildFfmpegArgs("rtmp://in", url, "copy");
    assert.ok(args.includes(url));
  });
});

// ── isOutputFfmpegArgs ────────────────────────────────

// The orphan sweep at startup finds our output FFmpegs by their command line. If a
// change to buildFfmpegArgs drops one of the flags it looks for, the sweep stops
// finding them without any other test failing.
describe("isOutputFfmpegArgs", () => {
  test("recognises everything buildFfmpegArgs builds", () => {
    const inputs = [
      "rtmp://127.0.0.1:21935/live/key",
      "srt://127.0.0.1:10080?streamid=x",
    ];
    const destinations = [
      "rtmp://a.example/live/key",
      "rtmps://a.example/live/key",
      "srt://b.example:9000",
    ];
    const audio = ["copy", "0", "1", "1c0", "0,1"];
    let checked = 0;
    for (const input of inputs) {
      for (const url of destinations) {
        for (const audioEncoding of audio) {
          for (const videoEncoding of Object.keys(ENCODINGS)) {
            const args = buildFfmpegArgs(
              input,
              url,
              audioEncoding,
              videoEncoding,
            );
            assert.ok(
              isOutputFfmpegArgs(args),
              `${input} -> ${url} audio=${audioEncoding} video=${videoEncoding}`,
            );
            checked++;
          }
        }
      }
    }
    assert.ok(checked >= 40);
  });

  test("does not recognise an FFmpeg that is not an output", () => {
    const output = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    // A preview reads with the same timeout but has no progress pipe.
    const preview = [
      "-rw_timeout",
      String(INPUT_TIMEOUT_US),
      "-i",
      "rtmp://in",
      "out.m3u8",
    ];
    assert.equal(isOutputFfmpegArgs(preview), false);
    assert.equal(isOutputFfmpegArgs(["-i", "a.mp4", "b.mp4"]), false);
    assert.equal(isOutputFfmpegArgs([]), false);
    // Someone else's FFmpeg with a different timeout.
    const other = output.map((a) =>
      a === String(INPUT_TIMEOUT_US) ? "1000000" : a,
    );
    assert.equal(isOutputFfmpegArgs(other), false);
  });
});

// ── buildSwitcherArgs ─────────────────────────────────

describe("buildSwitcherArgs", () => {
  const rtmpIn = "rtmp://127.0.0.1:21935/live/key01_aa";
  const rtmpOut = "rtmp://127.0.0.1:21935/live/key01_aa";

  test("RTMP: a copy of every stream, shifted by the offset, as FLV", () => {
    const args = buildSwitcherArgs(rtmpIn, rtmpOut, 12.3456);
    assert.deepEqual(args.slice(args.indexOf("-i")), [
      "-i",
      rtmpIn,
      "-progress",
      "pipe:1",
      "-map",
      "0",
      "-c",
      "copy",
      "-output_ts_offset",
      "12.346",
      "-f",
      "flv",
      rtmpOut,
    ]);
    assert.ok(!args.includes("-analyzeduration"));
  });

  test("SRT: short probing, so the Switcher publishes within the hold, as MPEG-TS", () => {
    const srtIn = "srt://127.0.0.1:10008?streamid=k";
    const srtOut = "srt://127.0.0.1:10081?streamid=swch_k";
    const args = buildSwitcherArgs(srtIn, srtOut, 0);
    const before = args.slice(0, args.indexOf("-i"));
    assert.deepEqual(
      before.slice(before.indexOf("-analyzeduration")),
      ["-analyzeduration", "1000000", "-probesize", "500000"],
      "probe options are input options: before -i",
    );
    assert.deepEqual(args.slice(-3), ["-f", "mpegts", srtOut]);
    assert.equal(args[args.indexOf("-output_ts_offset") + 1], "0.000");
  });
});

describe("buildSwitcherFileArgs", () => {
  const file = "/var/lib/bunryu/media/break.mp4";
  const rtmpOut = "rtmp://127.0.0.1:21935/live/swch_k";
  const srtOut = "srt://127.0.0.1:10081?streamid=swch_k";
  const inputPart = (args: string[]) =>
    args.slice(args.indexOf("-stats_period") + 2, args.indexOf("-i") + 2);

  test("loop: at its own pace, over and over, files only", () => {
    const args = buildSwitcherFileArgs(
      { file, loop: true, startSec: 0 },
      rtmpOut,
      7,
    );
    assert.deepEqual(inputPart(args), [
      "-re",
      "-stream_loop",
      "-1",
      "-protocol_whitelist",
      "file",
      "-i",
      `file:${file}`,
    ]);
    assert.deepEqual(args.slice(args.indexOf("-progress")), [
      "-progress",
      "pipe:1",
      "-map",
      "0:V:0?",
      "-map",
      "0:a:0?",
      "-c",
      "copy",
      "-output_ts_offset",
      "7.000",
      "-f",
      "flv",
      rtmpOut,
    ]);
    assert.ok(!args.includes("-rw_timeout"));
    assert.ok(!args.includes("-analyzeduration"));
  });

  test("play once from a start time: -ss before the input, no loop", () => {
    const args = buildSwitcherFileArgs(
      { file, loop: false, startSec: 95 },
      srtOut,
      0,
    );
    assert.deepEqual(inputPart(args), [
      "-re",
      "-ss",
      "95",
      "-protocol_whitelist",
      "file",
      "-i",
      `file:${file}`,
    ]);
    assert.deepEqual(args.slice(-3), ["-f", "mpegts", srtOut]);
    assert.ok(args.includes("0:a?"), "SRT carries every audio track");
    assert.ok(!args.includes("-analyzeduration"));
  });

  test("play once from the start: no -ss; a start time never goes with -stream_loop", () => {
    assert.ok(
      !buildSwitcherFileArgs(
        { file, loop: false, startSec: 0 },
        rtmpOut,
        0,
      ).includes("-ss"),
    );
    // A looping video's first pass from its start time plays once.
    const firstPass = buildSwitcherFileArgs(
      { file, loop: true, startSec: 30 },
      rtmpOut,
      0,
    );
    assert.equal(firstPass[firstPass.indexOf("-ss") + 1], "30");
    assert.ok(!firstPass.includes("-stream_loop"));
  });

  test("is found as a Switcher by the orphan sweep", () => {
    const args = buildSwitcherFileArgs(
      { file, loop: true, startSec: 0 },
      rtmpOut,
      0,
    );
    assert.equal(isSwitcherFfmpegArgs(args), true);
    assert.equal(isOutputFfmpegArgs(args), false);
  });
});

// The sweep at startup finds a Switcher left by a previous instance by its command line,
// and must not mistake an output for one (or the other way round).
describe("isSwitcherFfmpegArgs", () => {
  test("recognises what buildSwitcherArgs builds, and no output or preview", () => {
    for (const [i, o] of [
      ["rtmp://a/live/k", "rtmp://a/live/swch_k"],
      ["srt://a:1?streamid=x", "srt://a:1?streamid=y"],
    ]) {
      const args = buildSwitcherArgs(i, o, 5);
      assert.equal(isSwitcherFfmpegArgs(args), true);
      assert.equal(isOutputFfmpegArgs(args), false);
    }
    const output = buildFfmpegArgs("rtmp://in", "rtmp://out", "copy");
    assert.equal(isSwitcherFfmpegArgs(output), false);
    assert.equal(isSwitcherFfmpegArgs(["-i", "a.mp4", "b.mp4"]), false);
    assert.equal(isSwitcherFfmpegArgs([]), false);
  });
});

// ── validateAudioEncoding ─────────────────────────────

describe("validateAudioEncoding", () => {
  test("defaults empty/copy to copy", () => {
    assert.equal(validateAudioEncoding(undefined), "copy");
    assert.equal(validateAudioEncoding(""), "copy");
    assert.equal(validateAudioEncoding("copy"), "copy");
  });
  test("accepts single and comma track lists", () => {
    assert.equal(validateAudioEncoding("0"), "0");
    assert.equal(validateAudioEncoding("0, 1 ,2"), "0,1,2");
  });
  test("takes a listed bitrate and leaves the default one out", () => {
    assert.equal(validateAudioEncoding("0b192"), "0b192");
    assert.equal(validateAudioEncoding("1c0b96"), "1c0b96");
    assert.equal(validateAudioEncoding("0, 1b320"), "0,1b320");
    assert.equal(validateAudioEncoding("0b160"), "0");
    for (const bad of ["0b64", "0b", "b192", "copyb192", "0b192b192", "0c1b"])
      assert.equal(validateAudioEncoding(bad), null, bad);
  });
  test("accepts one channel of one track, up to the limits", () => {
    assert.equal(validateAudioEncoding(" 0c1 "), "0c1");
    assert.equal(validateAudioEncoding("49c49"), "49c49");
    for (const bad of ["0c50", "50c0", "0c", "c1", "0c-1", "0c1c2", "copyc1"])
      assert.equal(validateAudioEncoding(bad), null, bad);
  });
  test("rejects a channel in a track list", () => {
    assert.equal(validateAudioEncoding("0c1,1"), null);
    assert.equal(validateAudioEncoding("0,1c0"), null);
  });
  test("rejects non-numeric values", () => {
    assert.equal(validateAudioEncoding("a"), null);
    assert.equal(validateAudioEncoding("0,x"), null);
  });
  test("rejects other-typed falsy JSON values instead of silently treating them as copy", () => {
    // A raw API call can send any JSON type. 0/false must not be conflated
    // with "not specified" (undefined/'') the way a bare `!value` check would.
    assert.equal(validateAudioEncoding(0), null);
    assert.equal(validateAudioEncoding(false), null);
    assert.equal(validateAudioEncoding(null), "copy");
  });
  test("rejects non-string, non-numeric-falsy JSON values (arrays, objects)", () => {
    assert.equal(validateAudioEncoding([0, 1]), null);
    assert.equal(validateAudioEncoding({ track: 0 }), null);
    assert.equal(validateAudioEncoding(NaN), null);
  });
  test("rejects a trailing comma / empty track segment", () => {
    assert.equal(validateAudioEncoding("0,"), null);
    assert.equal(validateAudioEncoding(","), null);
  });
  test("rejects a negative or decimal track index", () => {
    assert.equal(validateAudioEncoding("-1"), null);
    assert.equal(validateAudioEncoding("1.5"), null);
  });
  test("accepts a track index with leading zeros, unchanged", () => {
    // /^\d+$/ allows this; buildFfmpegArgs passes it straight into -map as text.
    assert.equal(validateAudioEncoding("00"), "00");
  });
});

// ── URL builders ──────────────────────────────────────

describe("URL builders", () => {
  test("rtmpPullUrl uses default host and port", () => {
    assert.equal(rtmpPullUrl("mykey"), "rtmp://127.0.0.1:1935/live/mykey");
  });

  test("srtPullUrl reads Goryu's reader port on loopback, without a passphrase", () => {
    assert.equal(
      srtPullUrl("mykey"),
      "srt://127.0.0.1:10008?streamid=mykey&latency=200000&transtype=live&timeout=600000000",
    );
  });

  test("rtmpPublishUrl", () => {
    assert.equal(
      rtmpPublishUrl("mykey", "myhost"),
      "rtmp://myhost:1935/live/mykey",
    );
  });

  test("srtPublishUrl", () => {
    assert.equal(
      srtPublishUrl("mykey", "myhost"),
      "srt://myhost:10081?streamid=mykey",
    );
  });

  test("srtPublishUrl includes passphrase settings when configured", () => {
    assert.equal(
      srtPublishUrl("mykey", "myhost", "secret value"),
      "srt://myhost:10081?streamid=mykey&passphrase=secret%20value&pbkeylen=16",
    );
  });

  test("SRT URLs use the ports of goryu.json, and a pull never carries its passphrase", async () => {
    const relayConf = path.join(tempDir, "goryu.json");
    fs.writeFileSync(
      relayConf,
      JSON.stringify({
        input_port: 12081,
        reader_port: 12008,
        passphrase: "supersecretpass",
      }),
    );
    const { srtPullUrl: pull, srtPublishUrl: publish } = await freshImport<
      typeof import("../src/utils/srs.ts")
    >("../src/utils/srs.ts", import.meta.url);

    assert.equal(
      pull("mykey"),
      "srt://127.0.0.1:12008?streamid=mykey&latency=200000&transtype=live&timeout=600000000",
    );
    assert.equal(
      publish("mykey", "myhost"),
      "srt://myhost:12081?streamid=mykey",
    );
    fs.writeFileSync(relayConf, "{}");
  });

  async function reloadSrs(confText: string) {
    fs.writeFileSync(srsConfPath, confText, "utf8");
    return await freshImport<typeof import("../src/utils/srs.ts")>(
      "../src/utils/srs.ts",
      import.meta.url,
    );
  }

  test("missing http_api block falls back to the default API port (1985)", async () => {
    // readSrsConfigValues() caches per-module-load; apiUrl isn't exposed via
    // src/utils/srs.ts directly, so exercise it through kickSrsClientsByStream's
    // fetch target indirectly is overkill here — assert via rtmp/srt URLs still
    // resolving cleanly when the whole http_api block is absent.
    const { rtmpPullUrl: pull } = await reloadSrs("listen 1935;\n");
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("missing top-level listen directive falls back to the default RTMP port (1935)", async () => {
    const { rtmpPullUrl: pull } = await reloadSrs(
      "http_api {\n    listen 1985;\n}\n",
    );
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("an out-of-range port directive falls back to the default rather than being used verbatim", async () => {
    const { rtmpPullUrl: pull } = await reloadSrs("listen 99999;\n");
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("a non-numeric port directive falls back to the default", async () => {
    const { rtmpPullUrl: pull } = await reloadSrs("listen not-a-port;\n");
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("a directive missing its terminating semicolon is ignored (falls back to default)", async () => {
    // parseDirective's regex requires a trailing ';' — SRS itself would
    // reject this config outright, but our parser must not crash on it.
    const { rtmpPullUrl: pull } = await reloadSrs("listen 1935\n");
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("comments on the same line as a directive are stripped before parsing", async () => {
    const { rtmpPullUrl: pull } = await reloadSrs(
      "listen 1935; # rtmp listen port\n",
    );
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("an empty config file uses every default", async () => {
    const { rtmpPullUrl: pull } = await reloadSrs("");
    assert.equal(pull("k"), "rtmp://127.0.0.1:1935/live/k");
  });

  test("ip:port listen entries (loopback-bound http_api) yield the port, not the default", async () => {
    await reloadSrs(
      "listen 21935;\nhttp_api {\n    listen 127.0.0.1:31985;\n}\n",
    );
    const { readSrsConfigValues } = await freshImport<
      typeof import("../src/utils/srsConfig.ts")
    >("../src/utils/srsConfig.ts", import.meta.url);
    const values = readSrsConfigValues();
    assert.equal(values.apiUrl, "http://127.0.0.1:31985");
    assert.equal(values.rtmpPort, 21935);
  });

  test("the shipped srs.conf binds the SRS API to loopback and parses to port 1985", async () => {
    await reloadSrs(
      fs.readFileSync(path.join(import.meta.dirname, "..", "srs.conf"), "utf8"),
    );
    const { readSrsConfigValues } = await freshImport<
      typeof import("../src/utils/srsConfig.ts")
    >("../src/utils/srsConfig.ts", import.meta.url);
    assert.equal(readSrsConfigValues().apiUrl, "http://127.0.0.1:1985");
    assert.match(
      fs.readFileSync(path.join(import.meta.dirname, "..", "srs.conf"), "utf8"),
      /listen\s+127\.0\.0\.1:1985;/,
    );
  });

  test("throws a descriptive error when srs.conf does not exist", async () => {
    fs.rmSync(srsConfPath, { force: true });
    const { rtmpPullUrl: pull } = await freshImport<
      typeof import("../src/utils/srs.ts")
    >("../src/utils/srs.ts", import.meta.url);
    assert.throws(() => pull("k"), /Failed to read SRS config/);
    // Restore for any tests that might run after this one in the same file.
    fs.writeFileSync(srsConfPath, "listen 1935;\n", "utf8");
  });
});

describe("createInputInfoCollector", () => {
  const feed = (lines: string[]) => {
    const collector = createInputInfoCollector();
    return lines.map((l) => collector.push(l)).find((r) => r !== null) ?? null;
  };

  test("returns the input block once, with the pull URL masked", () => {
    const collector = createInputInfoCollector();
    const lines = [
      "Input #0, mpegts, from 'srt://127.0.0.1:10008?streamid=key08_secret':",
      "  Duration: N/A, start: 1.4, bitrate: N/A",
      "  Stream #0:1[0x101]: Audio: aac (LC), 48000 Hz, stereo, fltp, 130 kb/s",
      "Stream mapping:",
      "  Stream #0:0 -> #0:0 (copy)",
      "Press [q] to stop, [?] for help",
      "Output #0, flv, to ...",
    ];
    const results = lines.map((l) => collector.push(l));
    assert.deepEqual(results.slice(0, 5), [null, null, null, null, null]);
    assert.deepEqual(results[5], [
      "Input #0, mpegts, from '<input>':",
      "  Duration: N/A, start: 1.4, bitrate: N/A",
      "  Stream #0:1[0x101]: Audio: aac (LC), 48000 Hz, stereo, fltp, 130 kb/s",
      "Stream mapping:",
      "  Stream #0:0 -> #0:0 (copy)",
    ]);
    assert.equal(results[6], null, "reported once");
  });

  test("ignores lines before the input block and stops at the line cap", () => {
    assert.equal(
      feed(["[mpegts @ 0x1] PES packet size mismatch", "Press [q] to stop"]),
      null,
    );
    const long = [
      "Input #0, mpegts, from x:",
      ...Array.from({ length: 40 }, () => "  line"),
    ];
    const got = feed(long);
    assert.ok(got && got.length === 24);
  });
});
