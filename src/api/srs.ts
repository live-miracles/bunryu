import childProcess from "node:child_process";
import net from "node:net";
import type { Express } from "express";
import type { SrsEvent } from "../services/health.ts";
import type { InputProtocol, InputState } from "../services/inputState.ts";
import type { PipelineInputs } from "../services/pipelineInputs.ts";
import {
  createRejectedPublishes,
  isKeyShaped,
  type KeyState,
  type RejectedPublishes,
} from "../services/rejectedPublishes.ts";
import type { SharedEncodes } from "../services/renditions.ts";
import type { Db } from "../types.ts";
import type { KickStream } from "../utils/boundedKick.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  inputStreamName,
  matchStreamName,
  PIPELINE_INPUTS,
  type StreamNameForm,
} from "../utils/inputKeys.ts";
import { createLogThrottle } from "../utils/logThrottle.ts";
import { RENDITION_APP } from "../utils/renditions.ts";

const MAX_LOG_READ_BYTES = 100 * 1024;
const MAX_LOG_TAIL_LINES = 200;

// A refused publisher chooses its stream and app names, which can be tens of KB.
// They are logged so a typo in an encoder's key can be spotted, but cut to this
// many characters so a flood of long names cannot crowd the journal and the
// diagnostics out of their size caps.
const MAX_LOGGED_NAME_CHARS = 128;

function loggedName(name: string): string {
  // The hook body is JSON, so guard against a non-string despite the type.
  if (typeof name !== "string" || name.length <= MAX_LOGGED_NAME_CHARS)
    return name;
  return `${name.slice(0, MAX_LOGGED_NAME_CHARS)}…(${name.length} chars)`;
}

// All three only ever log to the journal (never a file), and only exist as
// systemd units in production — `npm run dev`/`npm run srs`/`npm run goryu`
// aren't systemd-managed, so these read as empty (source 'none') locally.
const SRS_SYSTEMD_UNIT = "srs.service";
const APP_SYSTEMD_UNIT = "bunryu.service";
const RELAY_SYSTEMD_UNIT = "goryu.service";

type LogSource = "journal" | "none";
interface LogTail {
  lines: string[];
  source: LogSource;
}

// One bounded journalctl run: its non-blank output lines and how it ended.
function runJournalctl(args: string[]): Promise<{
  err: childProcess.ExecFileException | null;
  lines: string[];
  stderr: string;
}> {
  return new Promise((resolve) => {
    childProcess.execFile(
      "journalctl",
      args,
      { timeout: 5000, maxBuffer: MAX_LOG_READ_BYTES },
      (err, stdout, stderr) => {
        const lines = stdout.split("\n").filter((l) => l.trim());
        resolve({ err, lines, stderr });
      },
    );
  });
}

// SRS colors its own stdout with ANSI SGR codes, which journald stores
// verbatim. Lines are passed through as-is; the dashboard's log viewer
// renders those codes as color instead of stripping them.
async function readJournalTail(
  unit: string,
  maxLines: number,
): Promise<string[]> {
  const args = ["-u", unit, "-n", String(maxLines), "--no-pager", "-o", "cat"];
  const { err, lines } = await runJournalctl(args);
  return err ? [] : lines;
}

async function readJournalOnlyTail(
  unit: string,
  maxLines: number,
): Promise<LogTail> {
  const lines = await readJournalTail(unit, maxLines);
  return { lines, source: lines.length > 0 ? "journal" : "none" };
}

// The prefix of the kernel log line that rtmp-limit.nft writes for a refused connection.
const RTMP_LIMIT_LOG_PREFIX = "bunryu rtmp connection limit";
const REFUSED_READ_ERROR_LOG_INTERVAL_MS = 60_000;

interface RefusedTail extends LogTail {
  error?: string;
}

// The nftables refusals of the RTMP per-source limit, from the kernel journal of this
// boot, oldest first like the other tails. journalctl exits 1 with nothing on stderr when
// no line matches; any other failure is reported, so it never reads as "none refused".
async function readRefusedConnections(maxLines: number): Promise<RefusedTail> {
  const { err, lines, stderr } = await runJournalctl([
    "-k",
    "--grep",
    RTMP_LIMIT_LOG_PREFIX,
    "-n",
    String(maxLines),
    "--reverse",
    "--no-pager",
    "-q",
    // Unlike the service tails, these lines carry no timestamp of their own.
    "-o",
    "short-iso",
  ]);
  if (err && !(err.code === 1 && !stderr.trim())) {
    return { lines: [], source: "none", error: stderr.trim() || err.message };
  }
  lines.reverse();
  return { lines, source: lines.length > 0 ? "journal" : "none" };
}

// How often the throttled log lines that stopped repeating get their count logged.
const LOG_FLUSH_INTERVAL_MS = 5000;
// A refused cross-protocol publish is retried every second by the relay; log it
// once per pipeline per window and count the rest.
const CROSS_PROTOCOL_LOG_INTERVAL_MS = 60_000;
// An encoder stuck reconnecting (or a key holder doing it on purpose) would write a
// line and a diagnostics event per publish. Log the first per pipeline per window
// and count the rest; short enough that a real reconnect's time stays visible.
const ALLOWED_PUBLISH_LOG_INTERVAL_MS = 10_000;

// Hook bodies come from SRS, but the hook listener is the one place that parses
// network-supplied text into our logs and dashboard state. A client IP is only
// ever an IP literal; anything else (newlines, markup) is dropped so a body can
// never forge log lines or dashboard entries.
function safeIp(raw: unknown): string {
  return typeof raw === "string" && net.isIP(raw) !== 0 ? raw : "unknown";
}
const MAX_LISTED_REJECTIONS = 25;

// Any connection from this host (all of 127.0.0.0/8): who may use the internal app and
// who is exempt from the play check. health.ts's isLoopbackIp is narrower on purpose.
function isLoopbackIp(ip: string): boolean {
  return ip === "::1" || ip.startsWith("127.") || ip.startsWith("::ffff:127.");
}

export function registerSrsHooks(
  app: Express,
  db: Db,
  inputState: InputState,
  pipelineInputs: Pick<PipelineInputs, "isLive" | "getProtocol">,
  kickRejected: KickStream,
  sharedEncodes: Pick<SharedEncodes, "servesStream">,
  rejectedPublishes: RejectedPublishes = createRejectedPublishes(),
  diagnostics?: DiagnosticsLogger,
): void {
  // Whether a key is a pipeline's only decides how a rejected attempt is labelled in the
  // dashboard (never whether it is accepted), so the set is cached and rebuilt only when
  // the config revision changes — a refused publisher can retry every 10-40ms and must not
  // turn into a DB query per attempt. Names that are not key-shaped are never looked up
  // at all.
  let keySetRev = -1;
  let assignedKeys = new Set<string>();
  const keyStateOf = (stream: string): KeyState => {
    if (!isKeyShaped(stream)) return "unknown";
    const rev = db.getConfigRev();
    if (rev !== keySetRev) {
      assignedKeys = new Set(
        db
          .listPipelines()
          .flatMap((p) => [
            p.streamKey,
            ...PIPELINE_INPUTS.map((input) =>
              inputStreamName(p.streamKey, input),
            ),
          ]),
      );
      keySetRev = rev;
    }
    return assignedKeys.has(stream) ? "assigned" : "unknown";
  };

  // Whether a name's publisher is live, and over which protocol, as the health poll saw it.
  // Each name is its own stream: the plain key as the pipeline's input, `main_<key>` and `back_<key>`
  // as the inputs of its own.
  const publisherOf = (
    pipelineId: number,
    form: StreamNameForm,
  ): { live: boolean; protocol: InputProtocol | null } =>
    form === "plain"
      ? {
          live: inputState.isLive(pipelineId),
          protocol: inputState.getProtocol(pipelineId),
        }
      : {
          live: pipelineInputs.isLive(pipelineId, form),
          protocol: pipelineInputs.getProtocol(pipelineId, form),
        };

  const crossProtocolLog = createLogThrottle({
    intervalMs: CROSS_PROTOCOL_LOG_INTERVAL_MS,
  });
  const allowedPublishLog = createLogThrottle({
    intervalMs: ALLOWED_PUBLISH_LOG_INTERVAL_MS,
  });
  setInterval(() => {
    for (const { key, suppressed } of crossProtocolLog.flush(Date.now())) {
      const [pipelineId, why] = key.split("|");
      console.log(
        `[srs-hook] ${suppressed} more rejected publish attempts for pipeline ${pipelineId} (${why}) were not logged`,
      );
    }
    for (const { key, suppressed } of allowedPublishLog.flush(Date.now())) {
      console.log(
        `[srs-hook] ${suppressed} more allowed publishes for pipeline ${key} were not logged`,
      );
    }
  }, LOG_FLUSH_INTERVAL_MS).unref();

  app.post("/api/srs/on_publish", (req, res) => {
    const stream = req.body?.stream as string | undefined;
    const hookApp = req.body?.app as string | undefined;
    const ip = safeIp(req.body?.ip);
    const protocol = (req.body?.tcUrl as string | undefined)?.startsWith(
      "srt://",
    )
      ? "srt"
      : "rtmp";

    // Records and logs a rejection. Repeats are throttled: the SRT relay
    // retries a refused publish every second. The IP goes before the
    // attacker-controlled name, which is JSON-quoted, so logs stay easy to
    // scan and cannot be made to look like a different client.
    const noteRejection = (
      name: string,
      keyState: KeyState,
      why: string,
    ): void => {
      const result = rejectedPublishes.record(
        name,
        keyState,
        protocol,
        ip === "unknown" ? null : ip,
      );
      if (!result.shouldLog) return;
      const suppressed =
        result.suppressed > 0
          ? ` (${result.suppressed} similar attempts suppressed)`
          : "";
      console.log(
        `[srs-hook] rejected publish from ${ip}: ${JSON.stringify(loggedName(name))} (${protocol}, ${why})${suppressed}`,
      );
      diagnostics?.event("publish-rejected", {
        stream: loggedName(name),
        app: hookApp === undefined ? null : loggedName(hookApp),
        protocol,
        ip,
        why,
        suppressed: result.suppressed,
      });
    };

    if (!stream) {
      noteRejection("", "unknown", "missing stream name");
      return res.status(400).json({ code: 400 });
    }

    // The reserved internal app carries shared encodes (renditions): the app's
    // own ffmpeg publishes them over loopback, so nothing else is accepted
    // there. It never carries a pipeline key, so this branch comes first.
    if (hookApp === RENDITION_APP) {
      const allowed =
        protocol === "rtmp" &&
        isLoopbackIp(ip) &&
        sharedEncodes.servesStream(stream);
      if (allowed) {
        console.log(
          `[srs-hook] allowed shared-encode publish from ${ip}: ${stream}`,
        );
        return res.json({ code: 0 });
      }
      noteRejection(stream, "unknown", "not a running shared encode");
      kickRejected(hookApp, stream);
      return res.status(403).json({ code: 403 });
    }

    // A pipeline's key, or its key with `main_` or `back_` in front (see matchStreamName).
    const match = matchStreamName(db.listPipelines(), stream);
    if (!match) {
      noteRejection(stream, "unknown", "unknown stream key");
      if (hookApp) kickRejected(hookApp, stream);
      return res.status(403).json({ code: 403 });
    }
    const { pipeline, form } = match;

    // Pipelines are published, read and probed only under live/<key>. A valid key
    // on another app would be allowed here and then never show up as the input.
    if (hookApp !== "live") {
      noteRejection(
        stream,
        "assigned",
        `app ${JSON.stringify(hookApp === undefined ? null : loggedName(hookApp))} is not live`,
      );
      return res.status(403).json({ code: 403 });
    }

    // The pipeline's backup setting decides which of its names take a publisher. With
    // backup off only the plain key is an input. With backup on, `main_<key>` and `back_<key>` are
    // the inputs, and the plain key carries what the Switcher puts on air, so it takes only
    // a publisher on this host. That cannot tell the Switcher from another local publisher
    // (the SRT relay, a restream output): see the security review.
    if (form !== "plain" && !pipeline.backup) {
      noteRejection(stream, "backup-off", "backup is off for this pipeline");
      if (hookApp) kickRejected(hookApp, stream);
      return res.status(403).json({ code: 403 });
    }
    if (form === "plain" && pipeline.backup && !isLoopbackIp(ip)) {
      noteRejection(
        stream,
        "backup-on",
        "backup is on: publish to `main_…` or `back_…`",
      );
      if (hookApp) kickRejected(hookApp, stream);
      return res.status(403).json({ code: 403 });
    }

    // SRS lets a same-key publish on a different protocol take over the
    // underlying source, but its own stats layer keeps the *original*
    // publisher's tcUrl/cid pinned — a same-key publish is treated as "a
    // duplicate publish event by bridge" and ignored — until the stream
    // fully drops to zero clients. That leaves our protocol tracking (and
    // the ffprobe URL it drives) permanently stuck on the old protocol: seen
    // in production as a stale "rtmp" badge and a failed encoding probe
    // after switching an already-live pipeline's publisher to SRT. Reject a
    // cross-protocol publish to an already-live pipeline outright so this
    // can't happen; the existing stream must be stopped first.
    const { live, protocol: currentProtocol } = publisherOf(pipeline.id, form);
    // The one exception is the Switcher swapping a backup pipeline's plain key to an input that
    // publishes the other protocol: the new publish arrives before the poll has seen the old
    // one go, and refusing it would leave the key without a publisher.
    const switcherSwap =
      form === "plain" && pipeline.backup && isLoopbackIp(ip);
    if (
      !switcherSwap &&
      live &&
      currentProtocol &&
      currentProtocol !== protocol
    ) {
      const why = `${form === "plain" ? "" : `${form} input `}already live via ${currentProtocol}, attempted ${protocol}`;
      if (
        crossProtocolLog.note(`${pipeline.id}|${why}`, Date.now()).shouldLog
      ) {
        console.log(
          `[srs-hook] rejected publish from ${ip}: ${stream} (${why})`,
        );
        diagnostics?.event("publish-rejected", {
          pipelineId: pipeline.id,
          stream,
          protocol,
          ip,
          why,
        });
      }
      return res.status(403).json({ code: 403 });
    }

    const logKey =
      form === "plain" ? String(pipeline.id) : `${pipeline.id}/${form}`;
    const logged = allowedPublishLog.note(logKey, Date.now());
    if (logged.shouldLog) {
      const held =
        logged.suppressed > 0
          ? ` (${logged.suppressed} more allowed publishes for pipeline ${logKey} were not logged)`
          : "";
      console.log(`[srs-hook] allowed publish from ${ip}: ${stream}${held}`);
      diagnostics?.event("publish-allowed", {
        pipelineId: pipeline.id,
        stream,
        protocol,
        ip,
        suppressed: logged.suppressed,
      });
    }
    return res.json({ code: 0 });
  });

  // Only the app's own ffmpeg/ffprobe (preview, outputs, health probes) ever
  // plays streams from SRS, and always over loopback. Rejecting every other
  // play makes the public RTMP/SRT ports ingest-only: knowing a stream key is
  // no longer enough to watch a stream. SRT plays fire this hook too (SRS
  // calls on_play for native SRT connections even with srt_to_rtmp off).
  app.post("/api/srs/on_play", (req, res) => {
    const ip =
      safeIp(req.body?.ip) === "unknown" ? "" : (req.body.ip as string);
    const stream = (req.body?.stream as string | undefined) ?? "";
    if (!isLoopbackIp(ip)) {
      // An SRT stream id without "m=publish" is a play request to SRS, so an
      // encoder with an incomplete id is rejected here, not in on_publish.
      // Record it like a refused publish so it is visible in the dashboard.
      const protocol = (req.body?.tcUrl as string | undefined)?.startsWith(
        "srt://",
      )
        ? "srt"
        : "rtmp";
      const result = rejectedPublishes.record(
        stream,
        keyStateOf(stream),
        protocol,
        ip || null,
        "play",
      );
      if (result.shouldLog) {
        const suppressed =
          result.suppressed > 0
            ? ` (${result.suppressed} similar attempts suppressed)`
            : "";
        console.log(
          `[srs-hook] rejected play from ${ip || "unknown"}: ${JSON.stringify(loggedName(stream))} (${protocol})${suppressed}`,
        );
      }
      return res.status(403).json({ code: 403 });
    }
    return res.json({ code: 0 });
  });
}

// Authenticated: unlike the SRS hooks above, this is read by the dashboard.
export function registerRejectedPublishesApi(
  app: Express,
  rejected: RejectedPublishes,
): void {
  app.get("/api/rejected-publishes", (_req, res) => {
    // A scan of the public RTMP port can create many entries; cap what the
    // dashboard has to render and say how many were left out.
    const all = rejected.list();
    res.json({
      rejected: all.slice(0, MAX_LISTED_REJECTIONS),
      omitted: Math.max(0, all.length - MAX_LISTED_REJECTIONS),
    });
  });
}

export function registerSrsLogsApi(
  app: Express,
  getSrsEvents: () => SrsEvent[],
): void {
  const refusedErrorLog = createLogThrottle({
    intervalMs: REFUSED_READ_ERROR_LOG_INTERVAL_MS,
  });
  // Failed reads since an error line that no recovery line has answered yet.
  let failedReads = 0;
  app.get("/api/srs-logs", async (_req, res) => {
    const [srs, dashboard, relay, refused] = await Promise.all([
      readJournalOnlyTail(SRS_SYSTEMD_UNIT, MAX_LOG_TAIL_LINES),
      readJournalOnlyTail(APP_SYSTEMD_UNIT, MAX_LOG_TAIL_LINES),
      readJournalOnlyTail(RELAY_SYSTEMD_UNIT, MAX_LOG_TAIL_LINES),
      readRefusedConnections(MAX_LOG_TAIL_LINES),
    ]);
    if (refused.error) {
      const { shouldLog, suppressed } = refusedErrorLog.note(
        "refused",
        Date.now(),
      );
      if (shouldLog || failedReads > 0) failedReads++;
      if (shouldLog) {
        const held =
          suppressed > 0 ? ` (${suppressed} earlier failures not logged)` : "";
        console.error(
          `[srs-logs] could not read refused RTMP connections from the kernel journal: ${refused.error}${held}`,
        );
      }
    } else if (failedReads > 0) {
      console.log(
        `[srs-logs] reading refused RTMP connections recovered after ${failedReads} failed reads`,
      );
      failedReads = 0;
    }
    res.json({ events: getSrsEvents(), srs, dashboard, relay, refused });
  });
}
