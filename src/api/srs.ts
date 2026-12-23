import childProcess from "node:child_process";
import net from "node:net";
import type { Express, NextFunction, Request, Response } from "express";
import type { SrsEvent } from "../services/health.ts";
import type { InputProtocol, InputState } from "../services/inputState.ts";
import type { PipelineInputs } from "../services/pipelineInputs.ts";
import {
  createRejectedPublishes,
  isKeyShaped,
  type KeyState,
  type RejectedKind,
  type RejectedPublishes,
  type RejectingHook,
} from "../services/rejectedPublishes.ts";
import type { SharedEncodes } from "../services/renditions.ts";
import type { Db, Pipeline, PipelineInput } from "../types.ts";
import type { KickStream } from "../utils/boundedKick.ts";
import type { DiagnosticsLogger } from "../utils/diagnostics.ts";
import {
  allStreamNames,
  matchStreamName,
  type StreamNameForm,
} from "../utils/inputKeys.ts";
import { createLogThrottle } from "../utils/logThrottle.ts";
import { RENDITION_APP } from "../utils/renditions.ts";
import { parseSrtStreamId } from "../utils/srtStreamId.ts";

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
// Goryu asks again on every reconnect, so a request the app cannot read (the two disagree
// on the contract) repeats; log each kind of fault once per window and count the rest.
const UNREADABLE_LOG_INTERVAL_MS = 60_000;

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

type KeyRuling =
  | { refusal: null; pipeline: Pipeline; form: StreamNameForm }
  // `kick` is for SRS's hook: whether to also disconnect whoever holds the name.
  | {
      refusal: { keyState: KeyState; why: string; kick: boolean };
      pipeline?: Pipeline;
    };

// The stream key rules of a publish, the same whoever asks: SRS's hook and Goryu's.
// `ip` is the publisher's as the asker sees it (see safeIp).
function ruleOnKey(
  pipelines: readonly Pipeline[],
  stream: string,
  app: string | undefined,
  ip: string,
): KeyRuling {
  // A pipeline's key, or its key with `back_` or `swch_` in front (see matchStreamName).
  const match = matchStreamName(pipelines, stream);
  if (!match) {
    return {
      refusal: { keyState: "unknown", why: "unknown stream key", kick: true },
    };
  }
  const { pipeline, form } = match;
  const refuse = (
    keyState: KeyState,
    why: string,
    kick: boolean,
  ): KeyRuling => ({ refusal: { keyState, why, kick }, pipeline });

  // Pipelines are published, read and probed only under live/<key>. A valid key
  // on another app would be allowed here and then never show up as the input.
  if (app !== "live") {
    const named = app === undefined ? null : loggedName(app);
    return refuse(
      "assigned",
      `app ${JSON.stringify(named)} is not live`,
      false,
    );
  }
  // The Switcher stream takes only a publisher on this host, and only while the pipeline has
  // a Switcher. From SRS's hook that cannot tell the Switcher from another local publisher
  // (a restream output): see the security review. Kicking goes by stream name, so with
  // backup on it would take down the pipeline's own Switcher and every output reading it.
  if (form === "switcher" && !(pipeline.backup && isLoopbackIp(ip))) {
    return refuse("switcher", "this name is the Switcher's", !pipeline.backup);
  }
  if (form === "backup" && !pipeline.backup) {
    return refuse("backup-off", "backup is off for this pipeline", true);
  }
  return { refusal: null, pipeline, form };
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
        db.listPipelines().flatMap((p) => allStreamNames(p.streamKey)),
      );
      keySetRev = rev;
    }
    return assignedKeys.has(stream) ? "assigned" : "unknown";
  };

  // Whether an input's publisher is live, and over which protocol, as the health poll saw it.
  // With backup on each input is watched for itself: the pipeline's own state is the on-air
  // input's, which may be the other one.
  const publisherOf = (
    pipeline: Pipeline,
    input: PipelineInput,
  ): { live: boolean; protocol: InputProtocol | null } => {
    const { id } = pipeline;
    return pipeline.backup
      ? {
          live: pipelineInputs.isLive(id, input),
          protocol: pipelineInputs.getProtocol(id, input),
        }
      : { live: inputState.isLive(id), protocol: inputState.getProtocol(id) };
  };

  const crossProtocolLog = createLogThrottle({
    intervalMs: CROSS_PROTOCOL_LOG_INTERVAL_MS,
  });
  const allowedPublishLog = createLogThrottle({
    intervalMs: ALLOWED_PUBLISH_LOG_INTERVAL_MS,
  });
  const unreadableLog = createLogThrottle({
    intervalMs: UNREADABLE_LOG_INTERVAL_MS,
  });
  // `fault` is one of a few fixed texts, never anything from the request: the stream id
  // holds the key.
  const noteUnreadable = (fault: string, status: number): void => {
    const { shouldLog, suppressed } = unreadableLog.note(fault, Date.now());
    if (!shouldLog) return;
    const held =
      suppressed > 0 ? ` (${suppressed} more like it were not logged)` : "";
    console.log(
      `[goryu-hook] cannot use a request (${fault}), answered ${status}${held}`,
    );
  };
  setInterval(() => {
    for (const { key, suppressed } of unreadableLog.flush(Date.now())) {
      console.log(
        `[goryu-hook] ${suppressed} more unusable requests (${key}) were not logged`,
      );
    }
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

  // Records and logs a rejection by either publish hook. Repeats are throttled: a refused
  // encoder retries every second. The IP goes before the attacker-controlled name, which
  // is JSON-quoted, so logs stay easy to scan and cannot be made to look like a different
  // client.
  const recordRejection = (
    name: string,
    keyState: KeyState,
    why: string,
    from: {
      protocol: "rtmp" | "srt";
      ip: string;
      app: string | undefined;
      kind?: RejectedKind;
      hook?: RejectingHook;
    },
  ): void => {
    const { protocol, ip, kind, hook = "srs-hook" } = from;
    const result = rejectedPublishes.record(
      name,
      keyState,
      protocol,
      ip === "unknown" ? null : ip,
      kind,
      hook,
    );
    if (!result.shouldLog) return;
    const suppressed =
      result.suppressed > 0
        ? ` (${result.suppressed} similar attempts suppressed)`
        : "";
    console.log(
      `[${hook}] rejected ${kind ?? "publish"} from ${ip}: ${JSON.stringify(loggedName(name))} (${protocol}, ${why})${suppressed}`,
    );
    diagnostics?.event("publish-rejected", {
      stream: loggedName(name),
      app: from.app === undefined ? null : loggedName(from.app),
      protocol,
      ip,
      why,
      suppressed: result.suppressed,
      ...(hook === "goryu-hook" ? { hook } : {}),
    });
  };

  app.post("/api/srs/on_publish", (req, res) => {
    const stream = req.body?.stream as string | undefined;
    const hookApp = req.body?.app as string | undefined;
    const ip = safeIp(req.body?.ip);
    const protocol = (req.body?.tcUrl as string | undefined)?.startsWith(
      "srt://",
    )
      ? "srt"
      : "rtmp";

    const noteRejection = (
      name: string,
      keyState: KeyState,
      why: string,
    ): void =>
      recordRejection(name, keyState, why, { protocol, ip, app: hookApp });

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
      // Not kicked: that goes by stream name, so an outside publish to a running encode's
      // name would take down the encode and its readers. The refusal keeps it out.
      noteRejection(stream, "unknown", "not a running shared encode");
      return res.status(403).json({ code: 403 });
    }

    const ruling = ruleOnKey(db.listPipelines(), stream, hookApp, ip);
    if (ruling.refusal) {
      const { keyState, why, kick } = ruling.refusal;
      noteRejection(stream, keyState, why);
      if (kick && hookApp) kickRejected(hookApp, stream);
      return res.status(403).json({ code: 403 });
    }
    const { pipeline, form } = ruling;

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
    // The Switcher stream is exempt: a switch to an input of the other protocol publishes it
    // with that one, and nothing reads the protocol of that stream from SRS.
    const { live, protocol: currentProtocol } =
      form === "switcher"
        ? { live: false, protocol: null }
        : publisherOf(pipeline, form);
    if (live && currentProtocol && currentProtocol !== protocol) {
      const why = `${form === "main" ? "" : `${form} input `}already live via ${currentProtocol}, attempted ${protocol}`;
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
      form === "main" ? String(pipeline.id) : `${pipeline.id}/${form}`;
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

  // Goryu's publish_hook: asked before it accepts an SRT encoder, and again before it
  // reconnects a running stream. It reads only the status. 403 refuses, and disconnects a
  // running encoder, so it is only for a definite no: a request that cannot be read is 400
  // and a failure inside is 500. It touches nothing in SRS (no kick, no protocol rule; the
  // SRS hook above still applies both). `ip` is the encoder's own, which SRS never sees.
  app.post("/api/goryu/on_publish", (req, res) => {
    const unreadable = (fault: string) => {
      noteUnreadable(fault, 400);
      return res.status(400).json({ code: 400 });
    };
    const streamId: unknown = req.body?.streamid;
    if (typeof streamId !== "string") return unreadable("no streamid string");
    const ip = safeIp(req.body.ip);
    const resource = parseSrtStreamId(streamId);
    if (!resource?.publish) {
      const name = resource?.stream ?? streamId;
      recordRejection(
        name,
        keyStateOf(name),
        "the SRT stream id does not ask to publish",
        {
          protocol: "srt",
          ip,
          app: resource?.app,
          kind: "play",
          hook: "goryu-hook",
        },
      );
      return res.status(403).json({ code: 403 });
    }
    const { refusal, pipeline } = ruleOnKey(
      db.listPipelines(),
      resource.stream,
      resource.app,
      ip,
    );
    if (refusal) {
      // With backup on, swch_ turns on where the encoder is. Not knowing is not a no.
      if (
        ip === "unknown" &&
        refusal.keyState === "switcher" &&
        pipeline?.backup
      ) {
        return unreadable("no usable ip");
      }
      recordRejection(resource.stream, refusal.keyState, refusal.why, {
        protocol: "srt",
        ip,
        app: resource.app,
        hook: "goryu-hook",
      });
      return res.status(403).json({ code: 403 });
    }
    return res.json({ code: 0 });
  });
  // A body the JSON parser refused never reaches the route. Its error quotes the body, so
  // only the status is logged; the hook listener's handler still answers.
  app.use(
    "/api/goryu/on_publish",
    (
      err: { status?: number },
      _req: Request,
      _res: Response,
      next: NextFunction,
    ) => {
      if (err.status && err.status < 500) {
        noteUnreadable("unreadable body", err.status);
      }
      next(err);
    },
  );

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
