import crypto from "node:crypto";
import BetterSqlite3 from "better-sqlite3";
import type {
  CreatePipelineOptions,
  Db,
  InputSettings,
  LayoutOrderEntry,
  OnAirInput,
  Output,
  OutputErrorKind,
  OutputErrorRecord,
  Pipeline,
  PipelineGroup,
  PipelineLog,
  PipelineLogEvent,
  VideoSettings,
} from "../types.ts";
import { readAppConfig } from "../utils/appConfig.ts";
import { ON_AIR_INPUTS } from "../utils/inputKeys.ts";
import { inputSettingsOver } from "../utils/inputSettings.ts";
import {
  outputJobId,
  pipelineEncodeJobIdPrefix,
  recordingJobId,
  switcherJobId,
} from "../utils/jobId.ts";
import { currentCrashRecord, toLastErrorString } from "../utils/lastError.ts";
import { setupDatabaseSchema } from "./schema.ts";

const PIPELINE_SELECT =
  "SELECT id, name, stream_key, group_id, backup, main_type, backup_type, auto_switch, on_air, record, record_split_min, video, video_mode, video_start_sec FROM pipelines";

// A stream key is only a secret: 32 random hex characters, with no label (ADR 0008).
function newStreamKey(): string {
  return crypto.randomBytes(16).toString("hex");
}

const PIPELINE_LOG_CAP = 100;
const LOG_RETENTION_LIMIT = 100;
const OUTPUT_ERROR_HISTORY_LIMIT = 10;
// Warning records may take at most this many of those slots, so a run of
// warnings can never push crashes and stops out of the history.
const OUTPUT_WARNING_HISTORY_LIMIT = 5;

// Output.lastError is "<ts_ms>\n<message>". It only surfaces a crash when that
// crash is also the *most recent* history entry.
// Every deliberate stop appends a 'stopped' marker (see outputs.ts), even
// with an empty message, specifically so it immediately supersedes any
// earlier crash here — "is this error still current" then falls out of
// history order alone, with no separate timestamp/marker to keep in sync. The
// one exception is a stop that followed repeated failures (failedAttempts), which
// stays current while the output remains stopped.
function trimOutputErrorHistory(
  history: OutputErrorRecord[],
): OutputErrorRecord[] {
  // Drop the oldest warnings beyond their share, then the oldest of anything
  // beyond the total.
  let warningsToDrop =
    history.filter((e) => e.kind === "warning").length -
    OUTPUT_WARNING_HISTORY_LIMIT;
  return history
    .filter((e) => {
      if (e.kind !== "warning" || warningsToDrop <= 0) return true;
      warningsToDrop--;
      return false;
    })
    .slice(-OUTPUT_ERROR_HISTORY_LIMIT);
}

function deriveOutputErrorFields(
  history: OutputErrorRecord[],
  desiredState: string,
): {
  lastError: string | null;
  hasErrorHistory: boolean;
} {
  return {
    lastError: toLastErrorString(currentCrashRecord(history, desiredState)),
    hasErrorHistory: history.length > 0,
  };
}

function rowToHistoryRecord(r: Record<string, unknown>): OutputErrorRecord {
  return {
    ts: r.ts as number,
    message: r.message as string,
    kind: r.kind as OutputErrorKind,
    ...(r.failed_attempts
      ? { failedAttempts: r.failed_attempts as number }
      : {}),
    ...(r.count !== null ? { count: r.count as number } : {}),
    ...(r.last_ts !== null ? { lastTs: r.last_ts as number } : {}),
    ...(r.recovered_ts !== null
      ? { recoveredTs: r.recovered_ts as number }
      : {}),
  };
}

function lastNonWarningIndex(history: OutputErrorRecord[]): number {
  for (let i = history.length - 1; i >= 0; i--)
    if (history[i].kind !== "warning") return i;
  return -1;
}

// What makes two crashes "the same" for grouping: the first and the last line of
// the message with numbers and addresses blanked, so pids, uptimes, bitrates and
// ffmpeg's `0x...` pointers do not tell attempts apart.
function crashSignature(message: string): string {
  const lines = message
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/0x[0-9a-f]+/gi, "0x#").replace(/\d+/g, "#"));
  return `${lines[0] ?? ""}\n${lines.at(-1) ?? ""}`;
}

function rowToPipeline(row: Record<string, unknown>): Pipeline {
  return {
    id: row.id as number,
    name: row.name as string,
    streamKey: row.stream_key as string,
    groupId: row.group_id as number | null,
    backup: row.backup === 1,
    mainType: row.main_type === "rtmp" ? "rtmp" : "srt",
    backupType: row.backup_type === "rtmp" ? "rtmp" : "srt",
    autoSwitch: row.auto_switch === 1,
    onAir: ON_AIR_INPUTS.find((input) => input === row.on_air) ?? "main",
    record: row.record === 1,
    recordSplitMinutes: row.record_split_min as number,
    video: (row.video as string | null) ?? null,
    videoMode: row.video_mode === "once" ? "once" : "loop",
    videoStartSec: row.video_start_sec as number,
  };
}

function rowToPipelineGroup(row: Record<string, unknown>): PipelineGroup {
  return {
    id: row.id as number,
    name: row.name as string,
    position: row.position as number,
  };
}

export function createDb(dbPath?: string): Db {
  const resolvedPath = dbPath ?? readAppConfig().databasePath;
  const sqlite = new BetterSqlite3(resolvedPath);
  // WAL mode not enabled: better-sqlite3 is synchronous with a single connection, so all
  // reads and writes are already serialized by the JS event loop — no concurrency benefit.
  try {
    setupDatabaseSchema(sqlite);
  } catch (err) {
    sqlite.close();
    throw err;
  }

  // Read prepared statements — load entire tables, combine in JS.
  // The dataset is small (~30 pipelines / 300+ outputs) so full-table reads
  // are cheaper and simpler than maintaining targeted per-entity queries.
  // Listed in the operator's order, the rows never put in one last.
  const stmtLoadPipelines = sqlite.prepare(
    `${PIPELINE_SELECT} ORDER BY position NULLS LAST, id`,
  );
  const stmtLoadOutputs = sqlite.prepare(
    "SELECT * FROM outputs ORDER BY pipeline_id, position NULLS LAST, id",
  );
  // Targeted single-row lookups for the hot retry / process-exit paths.
  const stmtGetPipeline = sqlite.prepare(`${PIPELINE_SELECT} WHERE id = ?`);
  const stmtGetOutput = sqlite.prepare("SELECT * FROM outputs WHERE id = ?");
  // Targeted per-pipeline lookups — avoids full-table scans in the hot restart
  // path where restartPipelineOutputs is called once per reconnecting pipeline.
  const stmtGetOutputsByPipeline = sqlite.prepare(
    "SELECT * FROM outputs WHERE pipeline_id = ? ORDER BY position NULLS LAST, id",
  );
  const stmtListPipelineGroups = sqlite.prepare(
    "SELECT id, name, position FROM pipeline_groups ORDER BY position",
  );
  const stmtGetSetting = sqlite.prepare(
    "SELECT value FROM settings WHERE key = ?",
  );
  const stmtSetSetting = sqlite.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );

  // Write prepared statements
  const stmtInsertPipelineGroup = sqlite.prepare(
    "INSERT INTO pipeline_groups (name, position) VALUES (?, ?)",
  );
  const stmtUpdatePipelineGroup = sqlite.prepare(
    "UPDATE pipeline_groups SET name = ?, position = ? WHERE id = ?",
  );
  const stmtDeletePipelineGroup = sqlite.prepare(
    "DELETE FROM pipeline_groups WHERE id = ?",
  );
  const stmtDeleteOutputsForPipeline = sqlite.prepare(
    "DELETE FROM outputs WHERE pipeline_id = ?",
  );
  const stmtSetDesiredStateForPipeline = sqlite.prepare(
    "UPDATE outputs SET desired_state = ? WHERE pipeline_id = ?",
  );
  const HISTORY_COLUMNS =
    "job_id, ts, kind, message, failed_attempts, count, last_ts, recovered_ts";
  const stmtGetJobHistory = sqlite.prepare(
    `SELECT ${HISTORY_COLUMNS} FROM job_history WHERE job_id = ? ORDER BY id`,
  );
  const stmtLoadOutputJobHistory = sqlite.prepare(
    `SELECT ${HISTORY_COLUMNS} FROM job_history WHERE job_id LIKE 'output:%' ORDER BY id`,
  );
  const stmtDeleteJobHistory = sqlite.prepare(
    "DELETE FROM job_history WHERE job_id = ?",
  );
  // substr, not LIKE, so a prefix match does not depend on wildcard characters.
  const stmtDeleteJobHistoryPrefix = sqlite.prepare(
    "DELETE FROM job_history WHERE substr(job_id, 1, length(@prefix)) = @prefix",
  );
  const stmtInsertJobHistory = sqlite.prepare(
    `INSERT INTO job_history (${HISTORY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtInsertOutput = sqlite.prepare(
    "INSERT INTO outputs (pipeline_id, name, desired_state, encoding, url, audio_encoding, watch_url) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtListOutputIdsOfPipeline = sqlite.prepare(
    "SELECT id FROM outputs WHERE pipeline_id = ?",
  );
  const stmtInsertPipelineLog = sqlite.prepare(
    "INSERT INTO pipeline_logs (pipeline_id, ts, event, message) VALUES (?, ?, ?, ?)",
  );
  const stmtPrunePipelineLogs = sqlite.prepare(
    `DELETE FROM pipeline_logs WHERE pipeline_id = ? AND id NOT IN (
            SELECT id FROM pipeline_logs WHERE pipeline_id = ? ORDER BY id DESC LIMIT ${PIPELINE_LOG_CAP}
        )`,
  );
  const stmtUpdatePipelineLog = sqlite.prepare(
    "UPDATE pipeline_logs SET message = ? WHERE id = ? AND pipeline_id = ?",
  );
  const stmtGetPipelineLogs = sqlite.prepare(
    "SELECT id, pipeline_id, ts, event, message FROM pipeline_logs WHERE pipeline_id = ? ORDER BY id DESC LIMIT ?",
  );
  const stmtListRecentPipelineLogs = sqlite.prepare(
    "SELECT id, pipeline_id, ts, event, message FROM pipeline_logs ORDER BY id DESC LIMIT ?",
  );
  const stmtCreateSession = sqlite.prepare(
    "INSERT OR REPLACE INTO sessions (token, created_at) VALUES (?, ?)",
  );
  const stmtDeleteSession = sqlite.prepare(
    "DELETE FROM sessions WHERE token = ?",
  );
  const stmtListSessions = sqlite.prepare("SELECT token FROM sessions");
  const stmtPruneExpiredSessions = sqlite.prepare(
    "DELETE FROM sessions WHERE created_at < ?",
  );

  function rowToPipelineLog(r: Record<string, unknown>): PipelineLog {
    return {
      id: r.id as number,
      pipelineId: r.pipeline_id as number,
      ts: r.ts as number,
      event: r.event as string,
      message: r.message as string,
    };
  }

  function loadAllPipelines(): Pipeline[] {
    return (stmtLoadPipelines.all() as Record<string, unknown>[]).map(
      rowToPipeline,
    );
  }

  function getOutputsByPipeline(pipelineId: number): Output[] {
    const histories = loadOutputHistories();
    return (
      stmtGetOutputsByPipeline.all(pipelineId) as Record<string, unknown>[]
    ).map((row) => rowToOutput(row, histories));
  }

  function loadAllOutputs(): Output[] {
    const histories = loadOutputHistories();
    return (stmtLoadOutputs.all() as Record<string, unknown>[]).map((row) =>
      rowToOutput(row, histories),
    );
  }

  function loadJobHistory(jobId: string): OutputErrorRecord[] {
    return (stmtGetJobHistory.all(jobId) as Record<string, unknown>[]).map(
      rowToHistoryRecord,
    );
  }

  // Every output's History in one read, by Job id: listings join it to the rows.
  function loadOutputHistories(): Map<string, OutputErrorRecord[]> {
    const byJob = new Map<string, OutputErrorRecord[]>();
    for (const r of stmtLoadOutputJobHistory.all() as Record<
      string,
      unknown
    >[]) {
      const jobId = r.job_id as string;
      const list = byJob.get(jobId) ?? [];
      list.push(rowToHistoryRecord(r));
      byJob.set(jobId, list);
    }
    return byJob;
  }

  // The History is rewritten whole: at most ten rows per Job, and one transaction, so
  // a reader never sees half of an update.
  const saveJobHistory = sqlite.transaction(
    (jobId: string, history: OutputErrorRecord[]) => {
      stmtDeleteJobHistory.run(jobId);
      for (const e of trimOutputErrorHistory(history))
        stmtInsertJobHistory.run(
          jobId,
          e.ts,
          e.kind,
          e.message,
          e.failedAttempts ?? null,
          e.count ?? null,
          e.lastTs ?? null,
          e.recoveredTs ?? null,
        );
    },
  );

  function rowToOutput(
    row: Record<string, unknown>,
    histories?: Map<string, OutputErrorRecord[]>,
  ): Output {
    const jobId = outputJobId(row.id as number);
    const errorHistory = histories
      ? (histories.get(jobId) ?? [])
      : loadJobHistory(jobId);
    return {
      id: row.id as number,
      pipelineId: row.pipeline_id as number,
      name: row.name as string,
      desiredState: row.desired_state as "running" | "stopped",
      videoEncoding: (row.encoding as string) || "copy",
      url: row.url as string,
      audioEncoding: (row.audio_encoding as string) || "copy",
      watchUrl: (row.watch_url as string) || "",
      ...deriveOutputErrorFields(errorHistory, row.desired_state as string),
    };
  }

  function getOutputById(id: number): Output | null {
    const row = stmtGetOutput.get(id) as Record<string, unknown> | undefined;
    return row ? rowToOutput(row) : null;
  }

  // Monotonic config revision, bumped on every config-shaping write (pipelines,
  // outputs, stream keys, settings). Clients compare the value delivered
  // with the health snapshot against the rev they loaded /api/config at; a higher
  // server rev means someone else edited the config and they should reload.
  //
  // Seeded from Date.now() (not 0) and bumped to the max of "current+1" and
  // Date.now() so it is (a) strictly increasing — even for several edits in the
  // same millisecond — and (b) always larger than any rev a client loaded before
  // a process restart. That makes a restart look like a config change to old
  // clients and prompts them to reload, which is the desired behaviour after a
  // deploy. It is kept in process memory only — no DB persistence needed.
  //
  // Deliberately excludes lastError and pipeline logs — those reach clients
  // through the health snapshot already, so bumping on them would cause needless
  // config reloads.
  let configRev = Date.now();
  const bumpConfigRev = (): void => {
    configRev = Math.max(configRev + 1, Date.now());
  };

  // Pipeline names are unique, compared without regard to case and surrounding space, so a
  // pasted configuration can match its pipelines by name. `exceptId` is the pipeline being
  // renamed, which may keep its own name.
  function pipelineNameTaken(name: string, exceptId?: number): boolean {
    const wanted = name.trim().toLowerCase();
    return loadAllPipelines().some(
      (p) => p.id !== exceptId && p.name.trim().toLowerCase() === wanted,
    );
  }

  // "Pipeline <id>", unless an operator already renamed another pipeline to that.
  function defaultPipelineName(id: number): string {
    let name = `Pipeline ${id}`;
    for (let n = 2; pipelineNameTaken(name); n++)
      name = `Pipeline ${id} (${n})`;
    return name;
  }

  // Call inside the transaction that deletes the outputs: reads their ids first.
  function deleteOutputHistoriesOfPipeline(pipelineId: number): void {
    for (const row of stmtListOutputIdsOfPipeline.all(pipelineId) as {
      id: number;
    }[]) {
      stmtDeleteJobHistory.run(outputJobId(row.id));
    }
  }

  // Insert one output row without bumping the config revision — callers bump
  // once per logical write (single create or a whole bulk batch).
  function insertOutput({
    pipelineId,
    name,
    videoEncoding = "copy",
    url,
    audioEncoding = "copy",
    watchUrl = "",
  }: {
    pipelineId: number;
    name: string;
    videoEncoding?: string;
    url: string;
    audioEncoding?: string;
    watchUrl?: string;
  }): number {
    const result = stmtInsertOutput.run(
      pipelineId,
      name,
      "stopped",
      videoEncoding,
      url,
      audioEncoding,
      watchUrl,
    );
    return Number(result.lastInsertRowid);
  }

  return {
    getSetting(key: string): string | null {
      const row = stmtGetSetting.get(key) as { value: string } | undefined;
      return row?.value ?? null;
    },

    getConfigRev(): number {
      return configRev;
    },

    setSetting(key: string, value: string): void {
      stmtSetSetting.run(key, value);
      bumpConfigRev();
    },

    listPipelineGroups(): PipelineGroup[] {
      return (stmtListPipelineGroups.all() as Record<string, unknown>[]).map(
        rowToPipelineGroup,
      );
    },

    replacePipelineGroups(
      groups: { id?: number; name: string }[],
    ): PipelineGroup[] {
      const existingIds = new Set(
        (stmtListPipelineGroups.all() as Record<string, unknown>[]).map(
          (row) => row.id as number,
        ),
      );
      const incomingIds = new Set(
        groups.filter((g) => g.id !== undefined).map((g) => g.id as number),
      );
      sqlite.transaction(() => {
        groups.forEach((group, index) => {
          if (group.id !== undefined && existingIds.has(group.id)) {
            stmtUpdatePipelineGroup.run(group.name, index, group.id);
          } else {
            stmtInsertPipelineGroup.run(group.name, index);
          }
        });
        for (const id of existingIds) {
          if (!incomingIds.has(id)) stmtDeletePipelineGroup.run(id);
        }
      })();
      bumpConfigRev();
      return (stmtListPipelineGroups.all() as Record<string, unknown>[]).map(
        rowToPipelineGroup,
      );
    },

    saveLayoutOrder(order: readonly LayoutOrderEntry[]): void {
      const placePipeline = sqlite.prepare(
        "UPDATE pipelines SET position = ? WHERE id = ?",
      );
      const placeOutput = sqlite.prepare(
        "UPDATE outputs SET position = ? WHERE id = ? AND pipeline_id = ?",
      );
      sqlite.transaction(() => {
        sqlite.prepare("UPDATE pipelines SET position = NULL").run();
        sqlite.prepare("UPDATE outputs SET position = NULL").run();
        order.forEach(({ id, outs }, index) => {
          placePipeline.run(index, id);
          outs.forEach((outputId, i) => {
            placeOutput.run(i, outputId, id);
          });
        });
      })();
      bumpConfigRev();
    },

    createPipeline(opts: CreatePipelineOptions = {}): Pipeline {
      if (opts.name !== undefined && pipelineNameTaken(opts.name)) {
        throw new Error(`A pipeline named "${opts.name}" already exists`);
      }
      const inputs = inputSettingsOver(opts.inputs ?? {});
      // The default name holds the id SQLite assigns, so the row is inserted with a
      // placeholder name and renamed in the same transaction: no reader sees it.
      const id = sqlite.transaction(() => {
        const result = sqlite
          .prepare(
            "INSERT INTO pipelines (name, stream_key, group_id, backup, auto_switch, main_type, backup_type, video, video_mode, video_start_sec) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            opts.name ?? "",
            newStreamKey(),
            opts.groupId ?? null,
            inputs.backup ? 1 : 0,
            inputs.autoSwitch ? 1 : 0,
            inputs.mainType,
            inputs.backupType,
            ...(inputs.backup && opts.video
              ? [
                  opts.video.video,
                  opts.video.videoMode,
                  opts.video.videoStartSec,
                ]
              : [null, "loop", 0]),
          );
        const newId = Number(result.lastInsertRowid);
        if (opts.name === undefined) {
          sqlite
            .prepare("UPDATE pipelines SET name = ? WHERE id = ?")
            .run(defaultPipelineName(newId), newId);
        }
        return newId;
      })();
      bumpConfigRev();
      return rowToPipeline(stmtGetPipeline.get(id) as Record<string, unknown>);
    },

    isPipelineNameTaken(name: string, exceptId?: number): boolean {
      return pipelineNameTaken(name, exceptId);
    },

    getPipeline(id: number): Pipeline | undefined {
      const row = stmtGetPipeline.get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToPipeline(row) : undefined;
    },

    listPipelines(): Pipeline[] {
      return loadAllPipelines();
    },

    updatePipeline(
      id: number,
      name: string,
      groupId?: number | null,
    ): Pipeline | null {
      // A pipeline that already has this exact name (one saved before names were unique)
      // can be saved again, so a group change is not blocked by it.
      const current = stmtGetPipeline.get(id) as
        | Record<string, unknown>
        | undefined;
      if (current && current.name !== name && pipelineNameTaken(name, id)) {
        throw new Error(`A pipeline named "${name}" already exists`);
      }
      const columns = ["name = ?"];
      const values: (string | number | null)[] = [name];
      if (groupId !== undefined) {
        columns.push("group_id = ?");
        values.push(groupId);
      }
      values.push(id);
      sqlite
        .prepare(`UPDATE pipelines SET ${columns.join(", ")} WHERE id = ?`)
        .run(...values);
      bumpConfigRev();
      const row = stmtGetPipeline.get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToPipeline(row) : null;
    },

    // `outputAudio` is the audio settings that change with the input types: both are saved or
    // neither is.
    setPipelineInputs(
      id: number,
      inputs: InputSettings,
      outputAudio: readonly { id: number; audioEncoding: string }[] = [],
    ): Pipeline | null {
      const backup = inputs.backup ? 1 : 0;
      const result = sqlite.transaction(() => {
        // Backup off means the main input is the only one, so it is the one on air, and there
        // is no video input.
        const updated = sqlite
          .prepare(
            `UPDATE pipelines SET backup = @backup, auto_switch = @autoSwitch,
               main_type = @mainType, backup_type = @backupType,
               on_air = CASE WHEN @backup = 1 THEN on_air ELSE 'main' END,
               video = CASE WHEN @backup = 1 THEN video ELSE NULL END,
               video_mode = CASE WHEN @backup = 1 THEN video_mode ELSE 'loop' END,
               video_start_sec = CASE WHEN @backup = 1 THEN video_start_sec ELSE 0 END
             WHERE id = @id`,
          )
          .run({
            backup,
            autoSwitch: inputs.autoSwitch ? 1 : 0,
            mainType: inputs.mainType,
            backupType: inputs.backupType,
            id,
          });
        const setAudio = sqlite.prepare(
          "UPDATE outputs SET audio_encoding = ? WHERE id = ? AND pipeline_id = ?",
        );
        for (const output of outputAudio)
          setAudio.run(output.audioEncoding, output.id, id);
        return updated;
      })();
      if (result.changes === 0) return null;
      bumpConfigRev();
      return rowToPipeline(stmtGetPipeline.get(id) as Record<string, unknown>);
    },

    setPipelineRecording(
      id: number,
      record: boolean,
      splitMinutes: number,
    ): Pipeline | null {
      const result = sqlite
        .prepare(
          "UPDATE pipelines SET record = ?, record_split_min = ? WHERE id = ?",
        )
        .run(record ? 1 : 0, splitMinutes, id);
      if (result.changes === 0) return null;
      bumpConfigRev();
      return rowToPipeline(stmtGetPipeline.get(id) as Record<string, unknown>);
    },

    setPipelineVideo(id: number, video: VideoSettings): Pipeline | null {
      const result = sqlite
        .prepare(
          "UPDATE pipelines SET video = ?, video_mode = ?, video_start_sec = ? WHERE id = ? AND backup = 1",
        )
        .run(video.video, video.videoMode, video.videoStartSec, id);
      if (result.changes === 0) return null;
      bumpConfigRev();
      return rowToPipeline(stmtGetPipeline.get(id) as Record<string, unknown>);
    },

    renamePipelineVideos(from: string, to: string): void {
      const result = sqlite
        .prepare("UPDATE pipelines SET video = ? WHERE video = ?")
        .run(to, from);
      if (result.changes > 0) bumpConfigRev();
    },

    setPipelineOnAir(id: number, onAir: OnAirInput): Pipeline | null {
      const result = sqlite
        .prepare("UPDATE pipelines SET on_air = ? WHERE id = ?")
        .run(onAir, id);
      if (result.changes === 0) return null;
      bumpConfigRev();
      return rowToPipeline(stmtGetPipeline.get(id) as Record<string, unknown>);
    },

    deletePipeline(id: number): boolean {
      // Its outputs go by ON DELETE CASCADE, their History here (ids are never
      // reused, so this is about size, not correctness).
      const result = sqlite.transaction(() => {
        deleteOutputHistoriesOfPipeline(id);
        stmtDeleteJobHistoryPrefix.run({
          prefix: pipelineEncodeJobIdPrefix(id),
        });
        stmtDeleteJobHistory.run(switcherJobId(id));
        stmtDeleteJobHistory.run(recordingJobId(id));
        return sqlite.prepare("DELETE FROM pipelines WHERE id = ?").run(id);
      })();
      if (result.changes > 0) bumpConfigRev();
      return result.changes > 0;
    },

    createOutput(params): Output {
      const id = insertOutput(params);
      bumpConfigRev();
      return getOutputById(id)!;
    },

    // Bulk create is all-or-nothing: a failure partway through (e.g. disk
    // error) must not leave a half-created batch behind, and the config
    // revision bumps once for the whole batch instead of once per row.
    createOutputs(paramsList): Output[] {
      const ids: number[] = [];
      sqlite.transaction(() => {
        for (const params of paramsList) {
          ids.push(insertOutput(params));
        }
      })();
      bumpConfigRev();
      return ids.map((id) => getOutputById(id)!);
    },

    getOutput(id: number): Output | null {
      return getOutputById(id);
    },

    listOutputs(): Output[] {
      return loadAllOutputs();
    },

    listOutputsForPipeline(pipelineId: number): Output[] {
      return getOutputsByPipeline(pipelineId);
    },

    updateOutput(
      id: number,
      { name, videoEncoding, url, audioEncoding, watchUrl },
    ): Output | null {
      if (!getOutputById(id)) return null;
      sqlite
        .prepare(
          "UPDATE outputs SET name = ?, encoding = ?, url = ?, audio_encoding = ?, watch_url = ? WHERE id = ?",
        )
        .run(name, videoEncoding, url, audioEncoding, watchUrl, id);
      bumpConfigRev();
      return getOutputById(id);
    },

    setOutputDesiredState(
      id: number,
      desiredState: "running" | "stopped",
    ): Output | null {
      sqlite
        .prepare("UPDATE outputs SET desired_state = ? WHERE id = ?")
        .run(desiredState, id);
      bumpConfigRev();
      return getOutputById(id);
    },

    deleteOutput(id: number): boolean {
      const output = getOutputById(id);
      if (!output) return false;
      const result = sqlite.transaction(() => {
        stmtDeleteJobHistory.run(outputJobId(id));
        return sqlite.prepare("DELETE FROM outputs WHERE id = ?").run(id);
      })();
      if (result.changes > 0) bumpConfigRev();
      return result.changes > 0;
    },

    deleteOutputsForPipeline(pipelineId: number): void {
      const result = sqlite.transaction(() => {
        deleteOutputHistoriesOfPipeline(pipelineId);
        stmtDeleteJobHistoryPrefix.run({
          prefix: pipelineEncodeJobIdPrefix(pipelineId),
        });
        return stmtDeleteOutputsForPipeline.run(pipelineId);
      })();
      if (result.changes > 0) bumpConfigRev();
    },

    setDesiredStateForPipeline(
      pipelineId: number,
      state: "running" | "stopped",
    ): void {
      const result = stmtSetDesiredStateForPipeline.run(state, pipelineId);
      if (result.changes > 0) bumpConfigRev();
    },

    addJobHistory(
      jobId: string,
      message: string,
      kind: OutputErrorKind,
      failedAttempts?: number,
    ): void {
      const existing = loadJobHistory(jobId);
      // The same crash again, with nothing else (but warnings) since: one
      // record, so a Job failing the same way for an hour does not push
      // every other record out of the ten the History keeps.
      if (kind === "crash") {
        const at = lastNonWarningIndex(existing);
        const prev = existing[at];
        if (
          prev?.kind === "crash" &&
          prev.recoveredTs === undefined &&
          crashSignature(prev.message) === crashSignature(message)
        ) {
          existing[at] = {
            ...prev,
            count: (prev.count ?? 1) + 1,
            lastTs: Date.now(),
          };
          saveJobHistory(jobId, existing);
          return;
        }
      }
      saveJobHistory(jobId, [
        ...existing,
        {
          ts: Date.now(),
          message,
          kind,
          ...(failedAttempts ? { failedAttempts } : {}),
        },
      ]);
    },

    getJobHistory(jobId: string): OutputErrorRecord[] {
      return loadJobHistory(jobId);
    },

    markJobRecovered(jobId: string): number | null {
      const history = loadJobHistory(jobId);
      const at = lastNonWarningIndex(history);
      const crash = history[at];
      if (crash?.kind !== "crash" || crash.recoveredTs !== undefined)
        return null;
      history[at] = { ...crash, recoveredTs: Date.now() };
      saveJobHistory(jobId, history);
      return crash.count ?? 1;
    },

    // Returns the new row's id, for a line that is updated in place later.
    appendPipelineLog(
      pipelineId: number,
      event: PipelineLogEvent,
      message: string,
    ): number {
      const { lastInsertRowid } = stmtInsertPipelineLog.run(
        pipelineId,
        Date.now(),
        event,
        message,
      );
      stmtPrunePipelineLogs.run(pipelineId, pipelineId);
      return Number(lastInsertRowid);
    },

    // False when the row is gone (the log keeps only the newest 100 lines).
    updatePipelineLog(
      pipelineId: number,
      id: number,
      message: string,
    ): boolean {
      return stmtUpdatePipelineLog.run(message, id, pipelineId).changes > 0;
    },

    getPipelineLogs(
      pipelineId: number,
      limit = LOG_RETENTION_LIMIT,
    ): PipelineLog[] {
      return (
        stmtGetPipelineLogs.all(pipelineId, limit) as Record<string, unknown>[]
      ).map(rowToPipelineLog);
    },

    listRecentPipelineLogs(limit: number): PipelineLog[] {
      return (
        stmtListRecentPipelineLogs.all(limit) as Record<string, unknown>[]
      ).map(rowToPipelineLog);
    },

    listOutputHistories() {
      const histories = loadOutputHistories();
      return (stmtLoadOutputs.all() as Record<string, unknown>[]).flatMap(
        (r) => {
          const history = histories.get(outputJobId(r.id as number));
          return history
            ? [
                {
                  id: r.id as number,
                  pipelineId: r.pipeline_id as number,
                  name: r.name as string,
                  history,
                },
              ]
            : [];
        },
      );
    },

    createSession(token: string): void {
      stmtCreateSession.run(token, Date.now());
    },

    deleteSession(token: string): void {
      stmtDeleteSession.run(token);
    },

    listSessions(): string[] {
      return (stmtListSessions.all() as { token: string }[]).map(
        (r) => r.token,
      );
    },

    pruneExpiredSessions(maxAgeMs: number): void {
      stmtPruneExpiredSessions.run(Date.now() - maxAgeMs);
    },
  };
}
