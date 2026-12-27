import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ansiLineToHtml } from "../public/ts/core/ansi.ts";
import {
  completeOutputs,
  outputsToCopy,
  parseOutputsPayload,
  parseSingleOutputPayload,
  pasteResultMessage,
  splitNewOutputs,
  unknownEncodingError,
  withPastedAudio,
} from "../public/ts/core/output-payload.ts";

// The pasted output, or undefined when the paste was refused.
const outputOf = (parsed: ReturnType<typeof parseSingleOutputPayload>) =>
  "output" in parsed ? parsed.output : undefined;

const item = {
  name: " Main ",
  videoEncoding: "copy",
  url: "rtmp://h/app/k",
  audioEncoding: "copy",
  watchUrl: "https://youtu.be/abc",
};

describe("parseOutputsPayload", () => {
  const read = { ...item, name: "Main" };

  test("reads Copy's list and trims what it holds", () => {
    assert.deepEqual(parseOutputsPayload(JSON.stringify([item])), {
      outputs: [read],
    });
  });

  test("takes one object, a URL string in a list, and only a URL", () => {
    assert.deepEqual(parseOutputsPayload(JSON.stringify(item)), {
      outputs: [read],
    });
    const list = JSON.stringify([
      "rtmp://h/app/a",
      { url: " srt://h:1 ", name: " ", videoEncoding: null, watchUrl: "" },
    ]);
    assert.deepEqual(parseOutputsPayload(list), {
      outputs: [{ url: "rtmp://h/app/a" }, { url: "srt://h:1" }],
    });
  });

  test("splits plain URLs at whitespace, and at commas only before another URL", () => {
    const srt = "srt://h:1?streamid=#!::r=a,m=publish;x";
    const text = `rtmp://h/a rtmps://h/b\n\n\t${srt}, rtmp://h/c,rtmp://h/d;RTMP://h/e,\r\n`;
    const parsed = parseOutputsPayload(text);
    assert.ok("outputs" in parsed);
    assert.deepEqual(
      parsed.outputs.map((o) => o.url),
      [
        "rtmp://h/a",
        "rtmps://h/b",
        srt,
        "rtmp://h/c",
        "rtmp://h/d",
        "RTMP://h/e",
      ],
    );
  });

  test("one wrong item refuses the whole paste and is named", () => {
    const second = (fields: object) =>
      JSON.stringify([item, { ...item, ...fields }]);
    const none = "The clipboard has no destination URL or copied output.";
    const cases = [
      ["nope", none],
      ["YouTube stream key", none],
      ["  ", "No outputs found in clipboard."],
      ["[]", "No outputs found in clipboard."],
      ["[", "Clipboard content is not valid JSON."],
      ["[null]", "Pasted output: not an output or a destination URL."],
      ['{"name":"x"}', "Pasted output: no url."],
      [
        "rtmp://h/a YouTube rtmp://h/b",
        'Pasted item 2: "YouTube" is not an rtmp://, rtmps:// or srt:// URL.',
      ],
      [
        second({ url: "rtmp://h/a b" }),
        'Pasted item 2: "rtmp://h/a b" is not an rtmp://, rtmps:// or srt:// URL.',
      ],
      [second({ name: 1 }), "Pasted item 2: name must be text."],
      [
        second({ name: "x".repeat(81) }),
        "Pasted item 2: name must be at most 80 characters.",
      ],
      [
        second({ name: "a\u0007b" }),
        "Pasted item 2: name contains control characters.",
      ],
      [second({ watchUrl: 5 }), "Pasted item 2: watchUrl must be text."],
      [
        second({ watchUrl: "youtu.be/abc" }),
        "Pasted item 2: watchUrl must be an http:// or https:// link.",
      ],
      [
        second({ audioEncoding: "track 2" }),
        'Pasted item 2: "track 2" is not an audio setting.',
      ],
    ];
    for (const [text, error] of cases) {
      assert.deepEqual(parseOutputsPayload(text), { error }, text);
    }
  });

  test("takes every way an audio setting is written", () => {
    for (const audioEncoding of ["copy", "1", "1c0", "0,1", "0, 1", "1c0b192"])
      assert.ok(
        "outputs" in
          parseOutputsPayload(JSON.stringify({ ...item, audioEncoding })),
        audioEncoding,
      );
    for (const audioEncoding of ["copyb128", "0b100", "0,1c0"])
      assert.ok(
        "error" in
          parseOutputsPayload(JSON.stringify({ ...item, audioEncoding })),
        audioEncoding,
      );
  });

  test("an encoding the server does not have is refused and named", () => {
    const known = ["copy", "720p"];
    const outputs = [{ url: "rtmp://h/a" }, { url: "rtmp://h/b" }];
    assert.equal(unknownEncodingError(outputs, known), null);
    assert.equal(
      unknownEncodingError(
        [outputs[0]!, { ...outputs[1]!, videoEncoding: "8k" }],
        known,
      ),
      'Pasted item 2: "8k" is not a video encoding.',
    );
  });
});

describe("completeOutputs", () => {
  test("numbers unnamed outputs on from the pipeline's and defaults the rest", () => {
    const url = "rtmp://h/a";
    const rest = {
      url,
      videoEncoding: "copy",
      audioEncoding: "copy",
      watchUrl: "",
    };
    assert.deepEqual(
      completeOutputs([{ url }, { url, name: "B" }, { url }], 2),
      [
        { ...rest, name: "Output 3" },
        { ...rest, name: "B" },
        { ...rest, name: "Output 5" },
      ],
    );
  });
});

describe("withPastedAudio", () => {
  test("makes each output's audio suit the input and its destination", () => {
    const rtmp = { url: "rtmp://h/app/k" };
    const outputs = completeOutputs(
      [
        rtmp,
        { ...rtmp, audioEncoding: "copy" },
        { ...rtmp, audioEncoding: "0" },
        { url: "srt://h:1" },
        { url: "srt://h:2", audioEncoding: "0" },
        { ...rtmp, audioEncoding: "2" },
      ],
      0,
    );
    const audio = (types: ("srt" | "rtmp")[]) =>
      withPastedAudio(outputs, types).map((o) => o.audioEncoding);
    assert.deepEqual(audio(["srt"]), ["0", "0", "0", "copy", "0", "2"]);
    assert.deepEqual(audio(["rtmp"]), [
      "copy",
      "copy",
      "copy",
      "copy",
      "0",
      "2",
    ]);
  });
});

describe("parseSingleOutputPayload", () => {
  test("a bare destination URL leaves the other fields to the form", () => {
    assert.deepEqual(parseSingleOutputPayload(" rtmp://h/app/k\n"), {
      output: { url: "rtmp://h/app/k" },
    });
  });

  test("takes one output, also as a list of one", () => {
    const read = { ...item, name: "Main" };
    for (const text of [JSON.stringify(item), JSON.stringify([item])])
      assert.deepEqual(outputOf(parseSingleOutputPayload(text)), read);
  });

  test("refuses several outputs, and what the pipeline's Paste refuses", () => {
    const several = "Paste one output here; the pipeline's Paste adds several.";
    assert.deepEqual(parseSingleOutputPayload("rtmp://h/a rtmp://h/b"), {
      error: several,
    });
    assert.deepEqual(parseSingleOutputPayload(JSON.stringify([item, item])), {
      error: several,
    });
    assert.deepEqual(parseSingleOutputPayload('{"name":"x"}'), {
      error: "Pasted output: no url.",
    });
  });
});

describe("ansiLineToHtml", () => {
  test("colours a coloured stretch and closes it", () => {
    assert.equal(
      ansiLineToHtml("a \x1b[31mERROR\x1b[0m b"),
      'a <span class="text-error">ERROR</span> b',
    );
  });

  test("closes a span still open at the end of the line", () => {
    assert.equal(
      ansiLineToHtml("\x1b[33mwarn"),
      '<span class="text-warning">warn</span>',
    );
  });

  test("closes every span a multi-colour sequence opened", () => {
    assert.equal(
      ansiLineToHtml("\x1b[31;33mx"),
      '<span class="text-error"><span class="text-warning">x</span></span>',
    );
  });

  test("escapes the text and ignores codes it has no colour for", () => {
    assert.equal(ansiLineToHtml("\x1b[1m<b>&</b>"), "&lt;b&gt;&amp;&lt;/b&gt;");
  });

  test("a line with no codes is only escaped, and repeated calls agree", () => {
    assert.equal(ansiLineToHtml("plain <x>"), "plain &lt;x&gt;");
    assert.equal(
      ansiLineToHtml("\x1b[32mok\x1b[0m"),
      ansiLineToHtml("\x1b[32mok\x1b[0m"),
    );
  });
});

describe("splitNewOutputs", () => {
  const out = (name: string, url: string) => ({
    name,
    videoEncoding: "copy",
    url,
    audioEncoding: "copy",
    watchUrl: "",
  });

  test("keeps the outputs whose destination the pipeline does not use, in order", () => {
    const pasted = [out("A", "rtmp://h/a"), out("B", "rtmp://h/b")];
    assert.deepEqual(splitNewOutputs(["rtmp://h/x"], pasted), {
      fresh: pasted,
      skipped: [],
    });
  });

  test("skips an output whose destination an existing output has", () => {
    const pasted = [out("A", "rtmp://h/a"), out("B", "rtmp://h/b")];
    assert.deepEqual(splitNewOutputs(["rtmp://h/a"], pasted), {
      fresh: [pasted[1]],
      skipped: [pasted[0]],
    });
  });

  test("compares destinations without the surrounding whitespace", () => {
    const pasted = [out("A", " rtmp://h/a ")];
    assert.equal(splitNewOutputs(["rtmp://h/a"], pasted).fresh.length, 0);
    assert.equal(
      splitNewOutputs([" rtmp://h/a"], [out("A", "rtmp://h/a")]).fresh.length,
      0,
    );
  });

  test("keeps only the first of two pasted outputs with the same destination", () => {
    const pasted = [out("A", "rtmp://h/a"), out("B", "rtmp://h/a")];
    assert.deepEqual(splitNewOutputs([], pasted), {
      fresh: [pasted[0]],
      skipped: [pasted[1]],
    });
  });

  test("is exact: a different key or scheme is another destination", () => {
    const pasted = [out("A", "rtmp://h/app/k2"), out("B", "rtmps://h/app/k1")];
    assert.equal(splitNewOutputs(["rtmp://h/app/k1"], pasted).fresh.length, 2);
  });
});

describe("pasteResultMessage", () => {
  test("says how many were added and how many skipped", () => {
    assert.equal(pasteResultMessage(1, 0), "Pasted 1 output.");
    assert.equal(pasteResultMessage(3, 0), "Pasted 3 outputs.");
    assert.equal(
      pasteResultMessage(3, 2),
      "Pasted 3 outputs, skipped 2 with a destination this pipeline already uses.",
    );
  });

  test("says so when everything was skipped", () => {
    assert.match(pasteResultMessage(0, 1), /^Nothing pasted: the output has/);
    assert.match(
      pasteResultMessage(0, 4),
      /^Nothing pasted: all 4 outputs have/,
    );
  });
});

describe("Copy", () => {
  test("keeps only the five fields of an output", () => {
    const rows = [
      { ...item, id: "1-1", pipelineId: 1, desiredState: "running" },
    ];
    assert.deepEqual(outputsToCopy(rows), [item]);
  });
});
