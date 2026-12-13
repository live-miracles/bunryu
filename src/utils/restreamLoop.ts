import type { Db } from "../types.ts";
import { ownIngestKey } from "./destination.ts";
import { matchStreamName } from "./inputKeys.ts";

// An output that publishes into this server's own ingest feeds whichever pipelines read
// that stream key. A loop is a chain of such outputs that comes back to the key the
// output's own pipeline reads: A to itself, A to B to A, and so on. A key belongs to one
// pipeline, so a destination's key names the pipeline it feeds: its plain key or, with
// backup on, its `_main` or `_backup` input (the Switcher puts either on the plain key).
export interface RestreamLoopOptions {
  // An output that is being edited: its stored URL is about to be replaced.
  skipOutputId?: string;
}

export type RestreamLoopChecker = (
  pipelineId: number,
  url: string,
  options?: RestreamLoopOptions,
) => Promise<string | null>;

export function createRestreamLoopChecker(
  db: Pick<Db, "listPipelines" | "listOutputs">,
): RestreamLoopChecker {
  // One URL is resolved once however many checks look at it.
  const targets = new Map<string, Promise<string | null>>();
  const targetKey = (url: string): Promise<string | null> => {
    let known = targets.get(url);
    if (!known) {
      known = ownIngestKey(url).catch(() => null);
      targets.set(url, known);
    }
    return known;
  };

  return async (pipelineId, url, options = {}) => {
    const pipelines = db.listPipelines();
    const own = pipelines.find((p) => p.id === pipelineId);
    if (!own) return null;
    const first = await targetKey(url);
    if (first === null) return null;
    const feeds = (key: string) => matchStreamName(pipelines, key)?.pipeline;
    if (feeds(first)?.id === own.id) {
      return "destination publishes into this pipeline's own input, which would loop the stream back into itself";
    }

    // Outputs of the other pipelines, by pipeline. This pipeline's own outputs never need
    // following: reaching its key is the loop.
    const outputsOf = new Map<number, string[]>();
    for (const output of db.listOutputs()) {
      if (
        output.pipelineId === pipelineId ||
        output.id === options.skipOutputId
      )
        continue;
      const urls = outputsOf.get(output.pipelineId) ?? [];
      urls.push(output.url);
      outputsOf.set(output.pipelineId, urls);
    }

    const start = feeds(first);
    if (!start) return null;
    const seen = new Set<number>([start.id]);
    const queue = [start];
    while (queue.length > 0) {
      const pipeline = queue.shift() as (typeof queue)[number];
      for (const outputUrl of outputsOf.get(pipeline.id) ?? []) {
        const nextKey = await targetKey(outputUrl);
        if (nextKey === null) continue;
        const next = feeds(nextKey);
        if (next?.id === own.id) {
          return `destination loops back into this pipeline's input through pipeline "${pipeline.name}" (a restream loop)`;
        }
        if (next && !seen.has(next.id)) {
          seen.add(next.id);
          queue.push(next);
        }
      }
    }
    return null;
  };
}
