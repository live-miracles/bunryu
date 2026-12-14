import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RestreamTarget } from "../public/ts/core/destination.ts";
import {
  addOutputForm,
  destinationOf,
  editOutputForm,
  type OutputFormInvalid,
  type OutputFormValues,
  type SavedOutput,
  saveLabel,
  submitOutputForm,
} from "../public/ts/core/output-form.ts";
import type { SrtFormValues } from "../public/ts/core/srt.ts";
import { noInputUrls } from "./helpers/inputUrls.ts";

const targets: RestreamTarget[] = [
  {
    id: 7,
    name: "Plain",
    backup: false,
    rtmpPublishUrlLocal: "rtmp://127.0.0.1/live/key07",
    srtPublishUrlLocal:
      "srt://127.0.0.1:10080?streamid=#!::r=live/key07,m=publish",
    inputs: noInputUrls,
  },
];

const saved = (over: Partial<SavedOutput> = {}): SavedOutput => ({
  name: "Main",
  videoEncoding: "copy",
  url: "rtmp://a.rtmp.youtube.com/live2/abcd-efgh",
  audioEncoding: "copy",
  desiredState: "stopped",
  status: "stopped",
  ...over,
});

const values = (over: Partial<OutputFormValues> = {}): OutputFormValues => ({
  name: "Main",
  videoEncoding: "copy",
  audioEncoding: "copy",
  watchUrl: "",
  server: "youtube",
  destination: { key: "abcd-efgh", srt: null },
  ...over,
});

const srtFields = (over: Partial<SrtFormValues> = {}): SrtFormValues => ({
  mode: "caller",
  host: "srt.example.net",
  port: "9000",
  latency: "",
  passphrase: "",
  keyLen: "",
  streamId: "",
  ...over,
});

// What a test reads from a submission: `body` when it expects a save and `invalid` when it
// expects a refusal. submitOutputForm returns one case or the other, so this view of it
// holds the one cast, and a wrong expectation still fails on the assertion.
interface SubmissionView {
  ok: boolean;
  body: {
    name: string;
    watchUrl: string;
    videoEncoding: string;
    url: string;
    audioEncoding: string;
  };
  invalid: OutputFormInvalid;
}

const submit = (...args: Parameters<typeof submitOutputForm>) =>
  submitOutputForm(...args) as unknown as SubmissionView;

describe("addOutputForm", () => {
  test("the first output starts empty on a Custom RTMP destination", () => {
    assert.deepEqual(addOutputForm([], targets), {
      mode: "add",
      name: "Output 1",
      videoEncoding: "copy",
      destination: { server: "custom-rtmp", key: "" },
      audioEncoding: "copy",
      watchUrl: "",
      canCopy: false,
    });
  });

  test("is numbered after the outputs the pipeline has", () => {
    assert.equal(addOutputForm([saved(), saved()], targets).name, "Output 3");
  });

  test("is prefilled from the last output, without its stream key", () => {
    const form = addOutputForm(
      [
        saved({ url: "rtmp://other.example/app/first" }),
        saved({
          videoEncoding: "720p",
          audioEncoding: "1",
          url: "rtmp://a.rtmp.youtube.com/live2/abcd-efgh",
        }),
      ],
      targets,
    );
    assert.equal(form.videoEncoding, "720p");
    assert.equal(form.audioEncoding, "1");
    assert.equal(form.destination.server, "youtube");
    assert.equal(form.destination.key, "", "the key is never reused");
  });
});

describe("editOutputForm", () => {
  test("shows the saved output, with its destination read back to a preset and key", () => {
    const form = editOutputForm(saved(), targets);
    assert.equal(form.mode, "edit");
    assert.equal(form.name, "Main");
    assert.deepEqual(form.destination, { server: "youtube", key: "abcd-efgh" });
    assert.equal(form.canCopy, true);
  });

  test("shows a Restream destination as its pipeline", () => {
    const form = editOutputForm(
      saved({ url: "rtmp://127.0.0.1/live/key07" }),
      targets,
    );
    assert.deepEqual(form.destination, { server: "restream-rtmp", key: "7" });
  });
});

describe("the watch link", () => {
  test("a new output starts without one, even when the last output has one", () => {
    const form = addOutputForm(
      [saved({ watchUrl: "https://youtu.be/abc" })],
      targets,
    );
    assert.equal(form.watchUrl, "");
  });

  test("a saved output shows its link, and an old one without a link shows none", () => {
    assert.equal(
      editOutputForm(saved({ watchUrl: "https://youtu.be/abc" }), targets)
        .watchUrl,
      "https://youtu.be/abc",
    );
    assert.equal(editOutputForm(saved(), targets).watchUrl, "");
  });

  test("is sent trimmed with a new output", () => {
    const result = submit(
      values({ watchUrl: "  https://youtu.be/abc " }),
      undefined,
      targets,
    );
    assert.equal(result.body.watchUrl, "https://youtu.be/abc");
  });

  test("a running output sends the link along with the rest", () => {
    const result = submit(
      values({ watchUrl: "https://youtu.be/abc" }),
      saved({ desiredState: "running" }),
      targets,
    );
    assert.equal(result.ok, true);
    assert.equal(result.body.watchUrl, "https://youtu.be/abc");
    assert.equal(result.body.url, "rtmp://a.rtmp.youtube.com/live2/abcd-efgh");
  });

  test("only an http(s) link is accepted, and it is flagged otherwise", () => {
    for (const bad of [
      "javascript:alert(1)",
      "youtube.com/watch",
      "ftp://x/y",
      "https://a b",
    ]) {
      const result = submit(values({ watchUrl: bad }), undefined, targets);
      assert.equal(result.ok, false, bad);
      assert.equal(result.invalid.watchUrl, true, bad);
      assert.equal(result.invalid.key, false, bad);
    }
    const running = submit(
      values({ watchUrl: "javascript:alert(1)" }),
      saved({ desiredState: "running" }),
      targets,
    );
    assert.equal(running.ok, false);
  });
});

describe("saveLabel", () => {
  const running = saved({ desiredState: "running", status: "running" });

  test("a changed destination or encoding on an output in use reads Save & restart", () => {
    const changes: Partial<OutputFormValues>[] = [
      { destination: { key: "other-key", srt: null } },
      { videoEncoding: "720p" },
      { audioEncoding: "1" },
    ];
    for (const change of changes) {
      assert.equal(
        saveLabel(values(change), running, targets),
        "Save & restart",
        JSON.stringify(change),
      );
    }
  });

  test("a changed name or link, or nothing, reads Save", () => {
    assert.equal(
      saveLabel(
        values({ name: "Renamed", watchUrl: "https://youtu.be/abc" }),
        running,
        targets,
      ),
      "Save",
    );
    assert.equal(saveLabel(values(), running, targets), "Save");
  });

  test("a stopped output, a new one or an unfinished destination reads Save", () => {
    const change = { videoEncoding: "720p" };
    assert.equal(saveLabel(values(change), saved(), targets), "Save");
    assert.equal(saveLabel(values(change), undefined, targets), "Save");
    assert.equal(
      saveLabel(
        values({ destination: { key: "", srt: null } }),
        running,
        targets,
      ),
      "Save",
    );
  });

  test("an output still exiting or waiting to retry counts as in use", () => {
    const change = { videoEncoding: "720p" };
    const retrying = saved({ desiredState: "stopped", status: "failed" });
    assert.equal(
      saveLabel(values(change), retrying, targets),
      "Save & restart",
    );
  });
});

describe("destinationOf", () => {
  test("an empty URL is a blank Custom RTMP", () => {
    assert.deepEqual(destinationOf("", targets), {
      server: "custom-rtmp",
      key: "",
    });
    assert.deepEqual(destinationOf(undefined, targets), {
      server: "custom-rtmp",
      key: "",
    });
  });
});

describe("submitOutputForm", () => {
  test("a valid new output sends the whole payload with the built URL", () => {
    const result = submit(values({ name: "  Main  " }), undefined, targets);
    assert.deepEqual(result, {
      ok: true,
      body: {
        name: "Main",
        videoEncoding: "copy",
        url: "rtmp://a.rtmp.youtube.com/live2/abcd-efgh",
        audioEncoding: "copy",
        watchUrl: "",
      },
    });
  });

  test("trims the key before building the URL", () => {
    const result = submit(
      values({ destination: { key: "  abcd-efgh ", srt: null } }),
      undefined,
      targets,
    );
    assert.equal(result.ok, true);
    assert.equal(result.body.url, "rtmp://a.rtmp.youtube.com/live2/abcd-efgh");
  });

  test("an empty name is flagged along with a bad destination, so both show", () => {
    const result = submit(
      values({ name: "", destination: { key: "", srt: null } }),
      undefined,
      targets,
    );
    assert.deepEqual(result, {
      ok: false,
      invalid: { name: true, watchUrl: false, key: true, srt: [] },
    });
  });

  test("an empty key is flagged", () => {
    const result = submit(
      values({ destination: { key: "", srt: null } }),
      undefined,
      targets,
    );
    assert.deepEqual(result.invalid, {
      name: false,
      watchUrl: false,
      key: true,
      srt: [],
    });
  });

  test("a Custom RTMP value that is not an rtmp URL is flagged", () => {
    const result = submit(
      values({
        server: "custom-rtmp",
        destination: { key: "example.net/app", srt: null },
      }),
      undefined,
      targets,
    );
    assert.equal(result.invalid.key, true);
  });

  test("a Restream pipeline that no longer exists is flagged", () => {
    const result = submit(
      values({
        server: "restream-rtmp",
        destination: { key: "99", srt: null },
      }),
      undefined,
      targets,
    );
    assert.equal(result.invalid.key, true);
  });

  test("a Restream destination sends the pipeline publish URL", () => {
    const result = submit(
      values({ server: "restream-srt", destination: { key: "7", srt: null } }),
      undefined,
      targets,
    );
    assert.equal(result.body.url, targets[0].srtPublishUrlLocal);
  });

  test("Custom SRT builds the URL from its fields", () => {
    const result = submit(
      values({
        server: "custom-srt",
        destination: { key: "", srt: srtFields({ latency: "240" }) },
      }),
      undefined,
      targets,
    );
    assert.equal(result.ok, true);
    assert.match(result.body.url, /^srt:\/\/srt\.example\.net:9000/);
    assert.match(result.body.url, /latency=240/);
  });

  test("Custom SRT names the fields that are wrong, not the key", () => {
    const result = submit(
      values({
        server: "custom-srt",
        destination: { key: "", srt: srtFields({ host: "", port: "0" }) },
      }),
      undefined,
      targets,
    );
    assert.deepEqual(result.invalid, {
      name: false,
      watchUrl: false,
      key: false,
      srt: ["host", "port"],
    });
  });

  test("a form without its destination row cannot be saved, and flags nothing", () => {
    const result = submit(values({ destination: null }), undefined, targets);
    assert.deepEqual(result, {
      ok: false,
      invalid: { name: false, watchUrl: false, key: false, srt: [] },
    });
  });

  test("Custom SRT with its fields missing from the row cannot be saved", () => {
    const result = submit(
      values({ server: "custom-srt", destination: { key: "", srt: null } }),
      undefined,
      targets,
    );
    assert.equal(result.ok, false);
  });

  test("editing a stopped output sends the whole payload", () => {
    const result = submit(
      values({ videoEncoding: "720p" }),
      saved({ desiredState: "stopped" }),
      targets,
    );
    assert.equal(result.ok, true);
    assert.equal(result.body.videoEncoding, "720p");
  });
});
