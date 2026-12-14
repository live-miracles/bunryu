import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  buildDestinationUrl,
  detectServer,
  isDestinationUrl,
  restreamChoices,
  restreamLabel,
  restreamOptions,
  type ServerId,
  sanitizedDestinationFor,
} from "../public/ts/core/destination.ts";

const localUrls = (key: string) => ({
  rtmpPublishUrlLocal: `rtmp://127.0.0.1/live/${key}`,
  srtPublishUrlLocal: `srt://127.0.0.1:10080?streamid=#!::r=live/${key},m=publish`,
});
const target = (id: number, name: string, key: string, backup: boolean) => ({
  id,
  name,
  backup,
  ...localUrls(key),
  inputs: {
    main: localUrls(`main_${key}`),
    backup: localUrls(`back_${key}`),
  },
});
const pipelines = [target(7, "Plain", "key07", false)];
const withBackup = [...pipelines, target(8, "Show", "8f8f", true)];

describe("detectServer and buildDestinationUrl", () => {
  test("a stored URL is read back to the preset and value that produce it", () => {
    const cases: [ServerId, string][] = [
      ["youtube", "abcd-efgh"],
      ["instagram", "123?s_bl=1&s_prp=xyz-1&token=t"],
      ["restream-rtmp", "7"],
      ["restream-srt", "7"],
      ["custom-rtmp", "rtmp://example.net/app/key"],
    ];
    for (const [server, key] of cases) {
      const built = buildDestinationUrl(server, key, pipelines);
      assert.ok("url" in built, `${server} ${key}`);
      assert.deepEqual(detectServer(built.url, pipelines), { server, key });
    }
  });

  test("an unrecognised URL is custom, by its scheme", () => {
    assert.deepEqual(detectServer("srt://h:1?mode=caller", pipelines), {
      server: "custom-srt",
      key: "srt://h:1?mode=caller",
    });
    assert.equal(
      detectServer("rtmps://h/app/k", pipelines).server,
      "custom-rtmp",
    );
  });

  test("an empty value, an unknown pipeline or a wrong scheme is an error", () => {
    assert.deepEqual(buildDestinationUrl("youtube", "", pipelines), {
      error: true,
    });
    assert.deepEqual(buildDestinationUrl("instagram", "", pipelines), {
      error: true,
    });
    assert.deepEqual(buildDestinationUrl("restream-rtmp", "99", pipelines), {
      error: true,
    });
    assert.deepEqual(
      buildDestinationUrl("custom-rtmp", "http://x/y", pipelines),
      {
        error: true,
      },
    );
    assert.deepEqual(
      buildDestinationUrl("custom-rtmp", "rtmp://x/y", pipelines),
      {
        url: "rtmp://x/y",
      },
    );
  });
});

describe("sanitizedDestinationFor", () => {
  test("drops the part that is unique to the stream and keeps the server", () => {
    assert.deepEqual(
      sanitizedDestinationFor("rtmp://example.net/app/secretkey", pipelines),
      {
        server: "custom-rtmp",
        key: "rtmp://example.net/app/",
      },
    );
    assert.deepEqual(sanitizedDestinationFor("rtmp://example.net", pipelines), {
      server: "custom-rtmp",
      key: "rtmp://example.net",
    });
    assert.deepEqual(
      sanitizedDestinationFor(
        "srt://h:9000?mode=caller&passphrase=correct%20horse&streamid=secret",
        pipelines,
      ),
      {
        server: "custom-srt",
        key: "srt://h:9000?mode=caller&passphrase=correct%20horse",
      },
    );
    for (const url of [
      "rtmp://a.rtmp.youtube.com/live2/abcd-efgh",
      pipelines[0].rtmpPublishUrlLocal,
    ]) {
      assert.equal(sanitizedDestinationFor(url, pipelines).key, "");
    }
  });
});

describe("isDestinationUrl", () => {
  test("recognises a pasted RTMP, RTMPS or SRT URL only", () => {
    assert.equal(isDestinationUrl("RTMPS://h/app/k"), true);
    assert.equal(isDestinationUrl("srt://h:1"), true);
    assert.equal(isDestinationUrl("https://h"), false);
    assert.equal(isDestinationUrl("abcd-efgh"), false);
  });
});

describe("restreamChoices", () => {
  const p = (id: number) => ({ id: String(id), name: `P${id}` });

  test("leaves out the pipeline itself", () => {
    assert.deepEqual(
      restreamChoices([p(1), p(2), p(3)], "2").map((x) => x.id),
      ["1", "3"],
    );
  });

  test("lists every pipeline when the form has none of its own yet", () => {
    assert.equal(restreamChoices([p(1), p(2)], "").length, 2);
  });
});

describe("restream into a pipeline with backup on", () => {
  test("is offered as its Main and Backup inputs, never by the plain key", () => {
    assert.deepEqual(restreamOptions(withBackup[1], ""), [
      { value: "8:main", label: "Show · Main" },
      { value: "8:backup", label: "Show · Backup" },
    ]);
    assert.deepEqual(restreamOptions(withBackup[0], ""), [
      { value: "7", label: "Plain" },
    ]);
  });

  test("each input's destination is read back to the option that produced it, for RTMP and SRT", () => {
    for (const server of ["restream-rtmp", "restream-srt"] as const) {
      for (const key of ["8:main", "8:backup"]) {
        const built = buildDestinationUrl(server, key, withBackup);
        assert.ok("url" in built);
        assert.match(
          built.url,
          new RegExp(`/${key.endsWith("main") ? "main" : "back"}_8f8f\\b`),
        );
        assert.deepEqual(detectServer(built.url, withBackup), { server, key });
      }
    }
  });

  test("a destination on the plain key, saved before backup was turned on, still reads back and saves", () => {
    const url = withBackup[1].rtmpPublishUrlLocal;
    const choice = detectServer(url, withBackup);
    assert.deepEqual(choice, { server: "restream-rtmp", key: "8" });
    assert.deepEqual(
      buildDestinationUrl(choice.server, choice.key, withBackup),
      {
        url,
      },
    );
    // It is listed only while it is the selected value.
    assert.equal(restreamOptions(withBackup[1], "8").at(-1)?.value, "8");
    assert.equal(restreamOptions(withBackup[1], "8:main").length, 2);
  });

  test("an input of a pipeline without backup is no destination", () => {
    assert.deepEqual(
      buildDestinationUrl("restream-rtmp", "7:main", withBackup),
      {
        error: true,
      },
    );
  });

  test("the output card names the input", () => {
    assert.equal(
      restreamLabel(withBackup[1].inputs.backup.srtPublishUrlLocal, withBackup),
      "srt:// Show · Backup",
    );
    assert.equal(
      restreamLabel(withBackup[0].rtmpPublishUrlLocal, withBackup),
      "rtmp:// Plain",
    );
  });
});
