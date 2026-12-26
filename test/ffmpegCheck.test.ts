import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { ffmpegEnv } from "../src/utils/ffmpeg.ts";
import {
  checkFfmpeg,
  missingFeatures,
  parseNames,
  parseProtocols,
} from "../src/utils/ffmpegCheck.ts";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bunryu-ffmpeg-check-"));
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

// Excerpts of the pinned ffmpeg 7.1 listings.
const PROTOCOLS = `Supported file protocols:
Input:
  file
  rtmp
  rtmps
  srt
Output:
  file
  rtmp
  rtmps
  srt
`;
const ENCODERS = `Encoders:
 V..... = Video
 A..... = Audio
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
`;
const RTMP_HELP = `rtmp AVOptions:
  -rtmp_buffer       <int>        ED......... Set buffer time (default 3000)
  -rtmp_chunk_size   <int>        E.......... Chunk size to announce (default 0)
`;

// A stand-in ffmpeg that prints the given listings, like the real one does.
function fakeFfmpeg(
  name: string,
  {
    protocols = PROTOCOLS,
    encoders = ENCODERS,
    rtmpHelp = RTMP_HELP,
  }: { protocols?: string; encoders?: string; rtmpHelp?: string } = {},
) {
  const file = path.join(tempDir, name);
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    file,
    `#!/bin/sh
case "$2" in
  -version) echo 'ffmpeg version n7.1.4 Copyright (c) 2000-2026 the FFmpeg developers' ;;
  -protocols) printf '%s' ${quote(protocols)} ;;
  -encoders) printf '%s' ${quote(encoders)} ;;
  -h) [ "$3" = protocol=rtmp ] && printf '%s' ${quote(rtmpHelp)} ;;
esac
`,
    { mode: 0o755 },
  );
  return file;
}

describe("ffmpeg listing parsers", () => {
  test("protocols are split into input and output", () => {
    const { input, output } = parseProtocols(
      "Input:\n  rtmp\n  srt\nOutput:\n  rtmp\n",
    );
    assert.deepEqual([...input], ["rtmp", "srt"]);
    assert.deepEqual([...output], ["rtmp"]);
  });

  test("encoder names come from the second column, not the legend", () => {
    assert.deepEqual([...parseNames(ENCODERS)], ["libx264", "aac"]);
  });

  test("a complete build is missing nothing", () => {
    assert.deepEqual(
      missingFeatures({
        protocols: PROTOCOLS,
        encoders: ENCODERS,
        rtmpHelp: RTMP_HELP,
      }),
      [],
    );
  });

  test("names each missing protocol direction and encoder", () => {
    const missing = missingFeatures({
      protocols: "Input:\n  rtmp\n  rtmps\nOutput:\n  rtmp\n  rtmps\n  srt\n",
      encoders: ENCODERS.replace(/.*libx264.*\n/, ""),
      rtmpHelp: RTMP_HELP,
    });
    assert.deepEqual(missing, ["srt input protocol", "libx264 encoder"]);
  });
});

describe("checkFfmpeg", () => {
  test("passes a complete build with a working ffprobe", async () => {
    const ffmpeg = fakeFfmpeg("ffmpeg-ok");
    const result = await checkFfmpeg(ffmpeg, ffmpeg);
    assert.deepEqual(result, {
      ok: true,
      version: "n7.1.4",
      missing: [],
      error: null,
    });
  });

  test("reports what an incomplete build lacks", async () => {
    const ffmpeg = fakeFfmpeg("ffmpeg-no-srt", {
      protocols: "Input:\n  rtmp\n  rtmps\n",
    });
    const result = await checkFfmpeg(ffmpeg, ffmpeg);
    assert.equal(result.ok, false);
    assert.deepEqual(result.missing, [
      "rtmp output protocol",
      "rtmps output protocol",
      "srt input protocol",
      "srt output protocol",
    ]);
  });

  test("reports a stock build, which lacks our chunk size patch", async () => {
    const ffmpeg = fakeFfmpeg("ffmpeg-stock", {
      rtmpHelp: RTMP_HELP.replace(/.*rtmp_chunk_size.*\n/, ""),
    });
    const result = await checkFfmpeg(ffmpeg, ffmpeg);
    assert.equal(result.ok, false);
    assert.deepEqual(result.missing, ["rtmp_chunk_size option"]);
  });

  test("reports a missing ffprobe", async () => {
    const ffmpeg = fakeFfmpeg("ffmpeg-no-probe");
    const result = await checkFfmpeg(
      ffmpeg,
      path.join(tempDir, "no-such-ffprobe"),
    );
    assert.equal(result.ok, false);
    assert.deepEqual(result.missing, ["ffprobe"]);
  });

  test("a binary that does not run is a result, not a throw", async () => {
    const missing = path.join(tempDir, "no-such-ffmpeg");
    const result = await checkFfmpeg(missing, missing);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /no-such-ffmpeg\) did not run/);
  });
});

describe("ffmpegEnv", () => {
  test("keeps only the variables ffmpeg can use", () => {
    const env = ffmpegEnv({
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      BUNRYU_DASHBOARD_PASSWORD: "secret",
      BUNRYU_CONFIG: "/etc/bunryu/bunryu.json",
      NODE_ENV: "production",
    });
    assert.deepEqual(env, {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
    });
  });
});
