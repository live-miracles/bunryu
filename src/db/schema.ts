import type Database from "better-sqlite3";

// Bump when a table, a column or a persisted format changes. There are no
// migrations: a database stamped with another version, or one that has tables but
// no stamp, is refused at startup (see DatabaseSchemaError) and has to be
// recreated. Only an empty database is stamped.
export const SCHEMA_VERSION = 14;

export class DatabaseSchemaError extends Error {}

// Throws DatabaseSchemaError unless the database is empty or stamped with this build's
// version. Read-only, so `npm run dev` can run it on a database before deciding to wipe it.
export function checkSchemaVersion(db: Database.Database): void {
  const found = db.pragma("user_version", { simple: true }) as number;
  const hasTables = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table'")
    .get();
  if (found !== SCHEMA_VERSION && (found !== 0 || hasTables)) {
    throw new DatabaseSchemaError(
      `Database ${found === 0 ? "has tables but no schema version stamp, which does not" : `schema version ${found} does not`} match this build (version ${SCHEMA_VERSION}). ` +
        "There are no migrations: stop the service, move db.sqlite aside (the installer keeps a backup when it wipes) and start again to create a fresh database.",
    );
  }
}

export function setupDatabaseSchema(db: Database.Database): void {
  checkSchemaVersion(db);
  db.pragma("foreign_keys = ON");
  // Nothing to write, so a restart works on a full disk.
  if (db.pragma("user_version", { simple: true }) === SCHEMA_VERSION) return;

  // One transaction with the stamp, so a start interrupted halfway cannot leave tables
  // without it, which the check above would refuse on the next start.
  db.transaction(() => {
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pipeline_groups (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            name     TEXT NOT NULL,
            position INTEGER NOT NULL
        )`,
    ).run();

    // `position` of a pipeline and of an output is its place in the order saved by dragging.
    // NULL until then, which lists last (see db/index.ts).
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pipelines (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT NOT NULL,
            stream_key TEXT UNIQUE NOT NULL,
            group_id   INTEGER REFERENCES pipeline_groups(id) ON DELETE SET NULL,
            backup      INTEGER NOT NULL DEFAULT 0,
            auto_switch INTEGER NOT NULL DEFAULT 0,
            main_type   TEXT NOT NULL DEFAULT 'srt' CHECK (main_type IN ('srt', 'rtmp')),
            backup_type TEXT NOT NULL DEFAULT 'srt' CHECK (backup_type IN ('srt', 'rtmp')),
            on_air      TEXT NOT NULL DEFAULT 'main' CHECK (on_air IN ('main', 'backup', 'video')),
            record      INTEGER NOT NULL DEFAULT 0,
            record_split_min INTEGER NOT NULL DEFAULT 0,
            video       TEXT,
            video_mode  TEXT NOT NULL DEFAULT 'loop' CHECK (video_mode IN ('loop', 'once')),
            video_start_sec INTEGER NOT NULL DEFAULT 0,
            position    INTEGER
        )`,
    ).run();

    // One output = one ffmpeg process that pulls the input once and pushes to a
    // single destination (url + audioEncoding). The pull protocol isn't stored here: it is
    // the type of the pipeline's on-air input.
    // An output's History is in job_history, under the Job id `output:<id>`.
    db.prepare(
      `CREATE TABLE IF NOT EXISTS outputs (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            pipeline_id     INTEGER NOT NULL,
            name            TEXT NOT NULL,
            desired_state   TEXT NOT NULL DEFAULT 'stopped',
            encoding        TEXT NOT NULL DEFAULT 'copy',
            url             TEXT NOT NULL DEFAULT '',
            audio_encoding  TEXT NOT NULL DEFAULT 'copy',
            watch_url       TEXT NOT NULL DEFAULT '',
            position        INTEGER,
            FOREIGN KEY(pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
        )`,
    ).run();

    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_outputs_pipeline ON outputs(pipeline_id)`,
    ).run();

    // A Job's History (ADR 0010): its starts, failures, stops, warnings and recoveries,
    // keyed by Job id (`output:<id>`) and capped per Job by db/index.ts (ten records, at
    // most five of them warnings). No foreign key, as a Job id is not one table's key:
    // whoever deletes the Job's subject deletes its rows (see deleteOutput).
    db.prepare(
      `CREATE TABLE IF NOT EXISTS job_history (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id          TEXT NOT NULL,
            ts              INTEGER NOT NULL,
            kind            TEXT NOT NULL CHECK (kind IN ('crash', 'stopped', 'warning', 'started')),
            message         TEXT NOT NULL,
            failed_attempts INTEGER,
            count           INTEGER,
            last_ts         INTEGER,
            recovered_ts    INTEGER
        )`,
    ).run();

    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_job_history_job ON job_history(job_id, id)`,
    ).run();

    db.prepare(
      `CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )`,
    ).run();

    db.prepare(
      `CREATE TABLE IF NOT EXISTS pipeline_logs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            pipeline_id INTEGER NOT NULL,
            ts          INTEGER NOT NULL,
            event       TEXT NOT NULL,
            message     TEXT NOT NULL,
            FOREIGN KEY(pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
        )`,
    ).run();

    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_pipeline_logs_pipeline ON pipeline_logs(pipeline_id, id DESC)`,
    ).run();

    db.prepare(
      `CREATE TABLE IF NOT EXISTS sessions (
            token      TEXT PRIMARY KEY,
            created_at INTEGER NOT NULL
        )`,
    ).run();

    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  })();
}
