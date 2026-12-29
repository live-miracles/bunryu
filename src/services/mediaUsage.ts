import type { Db } from "../types.ts";
import type { MediaUsage } from "./media.ts";
import type { Recordings } from "./recordings.ts";

// What the pipelines and the recordings do with the files of the media folder (ADR 0016): a
// video chosen as a pipeline's video input, a video on air, a file being recorded. A video on
// air or being recorded is not renamed or deleted; one that is only chosen may be, and a
// rename moves the pipelines with it.
export function mediaUsage(
  db: Pick<Db, "listPipelines" | "renamePipelineVideos">,
  recordings: Pick<Recordings, "recordingFiles">,
): MediaUsage {
  const pipelinesUsing = (name: string) =>
    db
      .listPipelines()
      .filter((p) => p.backup && p.video === name)
      .map(({ id, name: pipelineName }) => ({ id, name: pipelineName }));
  return {
    inUse(name) {
      const onAir = db
        .listPipelines()
        .filter((p) => p.backup && p.onAir === "video" && p.video === name)
        .map((p) => p.name);
      const reasons = [
        ...(onAir.length > 0 ? [`on air in ${onAir.join(", ")}`] : []),
        ...(recordings.recordingFiles().has(name) ? ["being recorded"] : []),
      ];
      return reasons.length > 0 ? reasons.join(" and ") : null;
    },
    recordingFiles: () => recordings.recordingFiles(),
    pipelinesUsing,
    renamed: (oldName, newName) => db.renamePipelineVideos(oldName, newName),
  };
}
