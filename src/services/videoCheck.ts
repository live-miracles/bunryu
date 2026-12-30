import type { SwitchRefusal } from "../types.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import type { MediaService, VideoProbe } from "./media.ts";

// The file of a video input, looked at before a switch or a save puts it on air.

// The video file as it was found: `name` is the file probed; `probe` is null when it is not in
// the media folder, and `error` says why it could not be looked at.
export interface VideoCheck {
  name: string;
  probe: VideoProbe | null;
  error: string | null;
}

export async function checkVideo(
  media: Pick<MediaService, "probe">,
  diagnostics: Pick<DiagnosticsLogger, "event"> | undefined,
  pipelineId: number,
  name: string,
): Promise<VideoCheck> {
  try {
    return { name, probe: await media.probe(name), error: null };
  } catch (err) {
    // Not a missing file (that is a null probe): a bad name, or a stat that failed.
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[video] cannot check ${name}:`, err);
    diagnostics?.event("video-check-failed", {
      pipelineId,
      video: name,
      error,
    });
    return { name, probe: null, error };
  }
}

// Why the video cannot go on air, or null when it can be played.
export function videoRefusal({
  name,
  probe,
  error,
}: VideoCheck): { reason: SwitchRefusal; error: string } | null {
  if (error === null && probe === null) {
    return {
      reason: "video-missing",
      error: `The video ${name} is not in the media folder`,
    };
  }
  if (probe?.probe) return null;
  return {
    reason: "video-unreadable",
    error: `The video ${name} cannot be read: ${error ?? probe?.probeError ?? "unknown error"}`,
  };
}
