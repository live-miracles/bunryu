import type { LegHistoryData, LegHistorySeries } from "../types.ts";
import { CHART_HISTORY_MS } from "./metrics-history.ts";

// The SRT details modal's leg history: everything the server holds for one pipeline, fetched
// whole when the modal opens and then grown by the new samples of each poll. Only the last
// pipeline opened is kept.

export interface LegHistoryDeps {
  // Every sample, or only those after this timestamp.
  fetch(pipelineId: string, after?: number): Promise<LegHistoryData | null>;
}

// 'superseded': another pipeline was opened meanwhile, or this one is already being fetched;
// leave the screen to that request.
export type LegHistoryOutcome = "ok" | "failed" | "superseded";

export interface LegHistory {
  // null until the pipeline's history has loaded.
  legs(pipelineId: string): LegHistorySeries[] | null;
  refresh(pipelineId: string): Promise<LegHistoryOutcome>;
}

const latestTs = (legs: LegHistorySeries[]): number | undefined => {
  const last = Math.max(...legs.map((leg) => leg.samples.at(-1)?.ts ?? 0));
  return last > 0 ? last : undefined;
};

// Adds the samples just fetched and drops those the server no longer holds. The relay
// identifies a leg by source IP: its port can change when the sender reconnects, so
// including the port would split one source into several charts.
function merge(
  held: LegHistorySeries[],
  fetched: LegHistorySeries[],
): LegHistorySeries[] {
  const byIp = new Map(held.map((leg) => [leg.ip, leg]));
  for (const leg of fetched) {
    const lastTs = byIp.get(leg.ip)?.samples.at(-1)?.ts ?? 0;
    byIp.set(leg.ip, {
      ...leg,
      samples: [
        ...(byIp.get(leg.ip)?.samples ?? []),
        ...leg.samples.filter((sample) => sample.ts > lastTs),
      ],
    });
  }
  const legs = [...byIp.values()];
  const oldest = (latestTs(legs) ?? 0) - CHART_HISTORY_MS;
  return legs
    .map((leg) => ({
      ...leg,
      samples: leg.samples.filter((sample) => sample.ts >= oldest),
    }))
    .filter((leg) => leg.samples.length > 0);
}

interface OpenHistory {
  pipelineId: string;
  legs: LegHistorySeries[] | null;
}

export function createLegHistory(deps: LegHistoryDeps): LegHistory {
  let open: OpenHistory | null = null;
  let fetching: OpenHistory | null = null;

  return {
    legs: (pipelineId) => (open?.pipelineId === pipelineId ? open.legs : null),
    async refresh(pipelineId) {
      if (open?.pipelineId !== pipelineId) open = { pipelineId, legs: null };
      const current = open;
      if (fetching === current) return "superseded";
      fetching = current;
      try {
        const data = await deps.fetch(
          pipelineId,
          current.legs ? latestTs(current.legs) : undefined,
        );
        if (open !== current) return "superseded";
        if (!data) return "failed";
        current.legs = merge(current.legs ?? [], data.legs);
        return "ok";
      } catch {
        // The API helper has already shown the connection banner.
        return open === current ? "failed" : "superseded";
      } finally {
        if (fetching === current) fetching = null;
      }
    },
  };
}
