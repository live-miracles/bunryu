import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  liveDotMode,
  livePublishMode,
  MASK,
  maskKey,
  maskSecrets,
  type PublishRow,
  publishRows,
} from "../public/ts/core/publish-modes.ts";

const ctx = {
  rtmpUrl: "rtmp://live.example.org:1935/live/3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
  streamKey: "3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
  passphrase: "pass phrase+1",
  relayPort: 10081,
  relayUrl:
    "srt://live.example.org:10081?mode=caller&streamid=#!::r=live/3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e,m=publish&passphrase=pass%20phrase%2B1&pbkeylen=16",
  relayBondedUrl:
    "srt://live.example.org:10081?mode=caller&grouptype=broadcast&streamid=#!::r=live/3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e,m=publish&passphrase=pass%20phrase%2B1&pbkeylen=16",
};

// The row with this label; a missing one fails the test where it is looked up.
function row(rows: PublishRow[], label: string): PublishRow {
  const found = rows.find((r) => r.label === label);
  assert.ok(found, `no "${label}" row`);
  return found;
}

const pipeline = (connected: boolean, isSrt: boolean, relayActive = false) => ({
  input: { connected, isSrt },
  srtBonding: { inputActive: relayActive },
});

describe("livePublishMode", () => {
  test("follows the protocol of the connected input; SRT sent straight to SRS opens the SRT tab without a dot", () => {
    assert.equal(livePublishMode(pipeline(false, false)), null);
    assert.equal(livePublishMode(pipeline(true, false)), "rtmp");
    assert.equal(livePublishMode(pipeline(true, true)), "srt");
    assert.equal(liveDotMode(pipeline(true, false)), "rtmp");
    assert.equal(liveDotMode(pipeline(true, true)), null);
  });

  test("an input arriving through the relay is the SRT mode, even before SRS accepts it", () => {
    assert.equal(livePublishMode(pipeline(false, false, true)), "srt");
    assert.equal(livePublishMode(pipeline(true, true, true)), "srt");
    assert.equal(liveDotMode(pipeline(true, true, true)), "srt");
  });
});

describe("maskSecrets", () => {
  test("masks a secret in plain and URL-encoded form and ignores an empty one", () => {
    const secrets = [
      {
        value: "3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
        masked: maskKey("3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"),
      },
      { value: "", masked: MASK },
      { value: "pass phrase+1", masked: MASK },
    ];
    assert.equal(
      maskSecrets("a/3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e/b", secrets),
      `a/${MASK}/b`,
    );
    assert.equal(maskSecrets("x=pass%20phrase%2B1", secrets), `x=${MASK}`);
  });

  test("the key inside an input's main_ or back_ name is masked, the prefix stays readable", () => {
    const secrets = [
      {
        value: "3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
        masked: maskKey("3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"),
      },
    ];
    assert.equal(
      maskSecrets(
        "rtmp://h/live/main_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
        secrets,
      ),
      `rtmp://h/live/main_${MASK}`,
    );
    assert.equal(
      maskSecrets(
        "srt://h?streamid=#!::r=live/back_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e,m=publish",
        secrets,
      ),
      `srt://h?streamid=#!::r=live/back_${MASK},m=publish`,
    );
  });

  test("a stream key is masked whole", () => {
    assert.equal(maskKey("3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"), MASK);
    assert.equal(maskKey("abcdefghijkl"), MASK);
  });
});

describe("publishRows", () => {
  test("RTMP: server URL, masked key and full URL; copy gives the real values", () => {
    const rows = publishRows("rtmp", ctx);
    assert.deepEqual(
      rows.map((r) => [r.label, r.shown, r.secret]),
      [
        ["Server URL", "rtmp://live.example.org:1935/live", false],
        ["Stream key", MASK, true],
        ["Full URL", `rtmp://live.example.org:1935/live/${MASK}`, false],
      ],
    );
    assert.equal(rows[1].value, "3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e");
    assert.equal(rows[2].value, ctx.rtmpUrl);
    assert.equal(rows[2].primary, true);
  });

  test("SRT uses the relay port and has a single-link and a bonded URL, in that order", () => {
    const rows = publishRows("srt", ctx);
    assert.deepEqual(
      rows.map((r) => [r.label, r.value]),
      [
        ["Host", "live.example.org"],
        ["Port", "10081"],
        ["Stream ID", "#!::r=live/3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e,m=publish"],
        ["Passphrase", "pass phrase+1"],
        ["Single-link URL", ctx.relayUrl],
        ["Bonded URL", ctx.relayBondedUrl],
      ],
    );
    assert.equal(rows[2].shown, `#!::r=live/${MASK},m=publish`);
    assert.equal(rows[3].shown, MASK);
    const shown = rows.map((r) => r.shown).join("\n");
    assert.ok(!shown.includes("3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"));
    assert.ok(!shown.includes("phrase+1") && !shown.includes("phrase%2B1"));
    assert.ok(row(rows, "Bonded URL").value.includes("grouptype=broadcast"));
    assert.ok(!row(rows, "Single-link URL").value.includes("grouptype"));
    const bare = publishRows("srt", { ...ctx, passphrase: "" });
    assert.ok(!bare.some((r) => r.label === "Passphrase"));
  });
});

describe("the key of a backup pipeline's input", () => {
  test("keeps its main_ or back_ prefix visible when masked", () => {
    assert.equal(
      maskKey("main_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"),
      `main_${MASK}`,
    );
    assert.equal(
      maskKey("back_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"),
      `back_${MASK}`,
    );
    assert.equal(maskKey("3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e"), MASK);
  });

  test("the rows show the masked name and copy the real one", () => {
    const main = {
      ...ctx,
      streamKey: "main_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
      rtmpUrl:
        "rtmp://live.example.org:1935/live/main_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
    };
    const rtmp = publishRows("rtmp", main);
    assert.equal(
      row(rtmp, "Full URL").shown,
      `rtmp://live.example.org:1935/live/main_${MASK}`,
    );
    assert.equal(row(rtmp, "Stream key").shown, `main_${MASK}`);
    assert.equal(
      row(rtmp, "Stream key").value,
      "main_3f9a0c1d5e7b2a4c6d8e0f1a2b3c4d5e",
    );
  });
});
