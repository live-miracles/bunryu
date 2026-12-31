import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";
import {
  parseOutputsPayload,
  parseSingleOutputPayload,
} from "../public/ts/core/output-payload.ts";
import { buildSrtOutputUrl, parseSrtUrl } from "../public/ts/core/srt.ts";

interface CopiedOutput {
  name: string;
  url: string;
  watchUrl: string;
  videoEncoding?: string;
  audioEncoding?: string;
}

const require = createRequire(import.meta.url);

// The JSON fixture is read with require: the test tsconfig has no resolveJsonModule.
const { vectors } = require("./fixtures/key-vault-clipboard-vectors.json") as {
  vectors: {
    description: string;
    copy: "all" | "one";
    clipboard: CopiedOutput | CopiedOutput[];
  }[];
};

// Paste leaves a blank field out.
const asRead = ({ watchUrl, ...output }: CopiedOutput) =>
  watchUrl ? { ...output, watchUrl } : output;

describe("a Key Vault copy", () => {
  for (const { description, copy, clipboard } of vectors) {
    const outputs = [clipboard].flat();

    test(`is pasted with every field kept: ${description}`, () => {
      const text = JSON.stringify(clipboard);
      if (copy === "all") {
        assert.deepEqual(parseOutputsPayload(text, ["copy"]), {
          outputs: outputs.map(asRead),
        });
      } else {
        assert.deepEqual(parseSingleOutputPayload(text, ["copy"]), {
          output: asRead(outputs[0]!),
        });
      }
    });
  }

  // Key Vault finds an output by the hash of its URL, so a URL the form writes differently
  // loses its status there.
  test("keeps its SRT URL when the output form saves it", () => {
    const urls = vectors
      .flatMap(({ clipboard }) => clipboard)
      .map(({ url }) => url)
      .filter((url) => url.startsWith("srt://"));
    assert.ok(urls.length > 0);
    for (const url of urls) {
      const settings = parseSrtUrl(url);
      assert.ok(settings.port !== null);
      assert.equal(
        buildSrtOutputUrl({ ...settings, port: settings.port }),
        url,
      );
    }
  });
});
