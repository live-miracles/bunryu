import type { DiagnosticsLogger } from "./diagnostics.ts";
import type { PipelineAlert, RaisedAlert } from "./srtLinkAlerts.ts";

// An alert absent for this many polls in a row (~30 s) ends its episode, so a condition that
// flickers poll to poll is one episode, not dozens.
export const ALERT_EPISODE_QUIET_POLLS = 6;

// Alerts are rebuilt every poll; an episode turns one condition's run of polls into one
// `pipeline-alert-started` and one `pipeline-alert-ended` diagnostics event. `track` is called
// once per poll for each pipeline with that poll's alerts, and returns them with `sinceMs`, the
// time each one's episode began. `keepOnly` ends the episodes of pipelines that are gone.
export interface AlertEpisodes {
  track(
    pipelineId: number,
    alerts: readonly RaisedAlert[],
    nowMs: number,
  ): PipelineAlert[];
  keepOnly(pipelineIds: Set<number>): void;
}

interface Episode {
  pipelineId: number;
  code: string;
  startedAtMs: number;
  lastSeenMs: number;
  activePolls: number;
  absentPolls: number;
  lastMessage: string;
}

export function createAlertEpisodes(
  diagnostics?: DiagnosticsLogger,
  quietPolls: number = ALERT_EPISODE_QUIET_POLLS,
): AlertEpisodes {
  // By `${pipelineId}:${code}`.
  const episodes = new Map<string, Episode>();

  function end(key: string, reason: string): void {
    const episode = episodes.get(key);
    if (!episode) return;
    episodes.delete(key);
    diagnostics?.event("pipeline-alert-ended", {
      pipelineId: episode.pipelineId,
      code: episode.code,
      durationMs: episode.lastSeenMs - episode.startedAtMs,
      activePolls: episode.activePolls,
      lastMessage: episode.lastMessage,
      reason,
    });
  }

  return {
    track(pipelineId, alerts, nowMs) {
      const seen = new Set<string>();
      const stamped: PipelineAlert[] = [];
      for (const alert of alerts) {
        const key = `${pipelineId}:${alert.code}`;
        seen.add(key);
        const episode = episodes.get(key);
        if (episode) {
          stamped.push({ ...alert, sinceMs: episode.startedAtMs });
          episode.lastSeenMs = nowMs;
          episode.activePolls += 1;
          episode.absentPolls = 0;
          episode.lastMessage = alert.message;
          continue;
        }
        episodes.set(key, {
          pipelineId,
          code: alert.code,
          startedAtMs: nowMs,
          lastSeenMs: nowMs,
          activePolls: 1,
          absentPolls: 0,
          lastMessage: alert.message,
        });
        stamped.push({ ...alert, sinceMs: nowMs });
        diagnostics?.event("pipeline-alert-started", {
          pipelineId,
          code: alert.code,
          severity: alert.severity,
          message: alert.message,
        });
      }
      for (const [key, episode] of episodes) {
        if (episode.pipelineId !== pipelineId || seen.has(key)) continue;
        episode.absentPolls += 1;
        if (episode.absentPolls >= quietPolls) end(key, "cleared");
      }
      return stamped;
    },

    keepOnly(pipelineIds) {
      for (const [key, episode] of episodes) {
        if (!pipelineIds.has(episode.pipelineId)) end(key, "pipeline deleted");
      }
    },
  };
}
