import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mediaUsage } from "../src/services/mediaUsage.ts";
import type { Pipeline } from "../src/types.ts";

const pipeline = (over: Partial<Pipeline>): Pipeline =>
  ({
    id: 1,
    name: "Main hall",
    backup: true,
    onAir: "main",
    video: null,
    ...over,
  }) as Pipeline;

function usage(pipelines: Pipeline[], recording: string[] = []) {
  const renames: string[][] = [];
  return {
    renames,
    usage: mediaUsage(
      {
        listPipelines: () => pipelines,
        renamePipelineVideos: (from, to) => {
          renames.push([from, to]);
        },
      },
      { recordingFiles: () => new Set(recording) },
    ),
  };
}

describe("media usage", () => {
  test("lists the pipelines whose video input a file is, backup on only", () => {
    const { usage: u } = usage([
      pipeline({ id: 1, name: "A", video: "slate.mp4" }),
      pipeline({ id: 2, name: "B", video: "other.mp4" }),
      pipeline({ id: 3, name: "C", video: "slate.mp4", backup: false }),
    ]);
    assert.deepEqual(u.pipelinesUsing("slate.mp4"), [{ id: 1, name: "A" }]);
  });

  test("a video on air or being recorded is in use; one only chosen is not", () => {
    const { usage: u } = usage(
      [
        pipeline({ id: 1, name: "A", video: "slate.mp4", onAir: "video" }),
        pipeline({ id: 2, name: "B", video: "slate.mp4", onAir: "video" }),
        pipeline({ id: 3, name: "C", video: "chosen.mp4" }),
      ],
      ["slate.mp4", "rec.ts"],
    );
    assert.equal(u.inUse("slate.mp4"), "on air in A, B and being recorded");
    assert.equal(u.inUse("rec.ts"), "being recorded");
    assert.equal(u.inUse("chosen.mp4"), null);
    assert.deepEqual([...u.recordingFiles()], ["slate.mp4", "rec.ts"]);
  });

  test("a rename moves the pipelines' references", () => {
    const { usage: u, renames } = usage([]);
    u.renamed("slate.mp4", "intro.mp4");
    assert.deepEqual(renames, [["slate.mp4", "intro.mp4"]]);
  });
});
