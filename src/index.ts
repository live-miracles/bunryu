import "./utils/startupGate.ts";

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import compression from "compression";
import express from "express";
import {
  checkIsAuthenticated,
  initializePassword,
  MissingInitialPasswordError,
  proxyTrust,
  registerAuthApi,
  requireAuth,
} from "./api/auth.ts";
import { registerConfigApi, serverNameOf } from "./api/config.ts";
import { jsonErrorHandler } from "./api/errors.ts";
import { registerEventsApi } from "./api/events.ts";
import { registerMediaApi } from "./api/media.ts";
import { registerMetricsApi } from "./api/metrics.ts";
import { registerOutputApi } from "./api/outputs.ts";
import { registerPipelineApi } from "./api/pipelines.ts";
import { registerHlsRoute, registerPreviewApi } from "./api/preview.ts";
import {
  rejectCrossSiteWrites,
  securityHeaders,
} from "./api/securityHeaders.ts";
import { registerSettingsApi } from "./api/settings.ts";
import {
  registerPublishHooks,
  registerRejectedPublishesApi,
  registerSrsLogsApi,
} from "./api/srs.ts";
import { registerSupportBundleApi } from "./api/supportBundle.ts";
import {
  readAppVersion,
  readVersions,
  registerVersionApi,
} from "./api/version.ts";
import { createDb } from "./db/index.ts";
import { DatabaseSchemaError } from "./db/schema.ts";
import { createHealthService } from "./services/health.ts";
import { createInputState } from "./services/inputState.ts";
import { createJobRunner } from "./services/jobs.ts";
import { createKeyVaultReporter } from "./services/keyVaultReporter.ts";
import { createMediaService } from "./services/media.ts";
import { mediaUsage } from "./services/mediaUsage.ts";
import { createOutputService } from "./services/outputs.ts";
import { createPipelineSource } from "./services/pipelineSource.ts";
import { createPreviewService } from "./services/preview.ts";
import {
  createRecordings,
  killOrphanedRecordings,
} from "./services/recordings.ts";
import { createRejectedPublishes } from "./services/rejectedPublishes.ts";
import { createSharedEncodes } from "./services/renditions.ts";
import { createResourceUsage } from "./services/resourceUsage.ts";
import { createSrtRelayService } from "./services/srtRelay.ts";
import { createSupportBundles } from "./services/supportBundle.ts";
import {
  createSwitcher,
  killOrphanedSwitchers,
  localSwitcherUrls,
} from "./services/switcher.ts";
import type { Db } from "./types.ts";
import { readAppConfig } from "./utils/appConfig.ts";
import { EXIT_NEEDS_OPERATOR } from "./utils/configCheck.ts";
import { createDiagnosticsLogger, runLogged } from "./utils/diagnostics.ts";
import { ffmpegEnv } from "./utils/ffmpeg.ts";
import { checkFfmpeg } from "./utils/ffmpegCheck.ts";
import {
  KEY_VAULT_SETTING,
  readStoredKeyVault,
} from "./utils/keyVaultConfig.ts";
import { mediaDir } from "./utils/mediaFolder.ts";
import { readUdpBufferCeilings } from "./utils/procStats.ts";
import { readRelayConfig } from "./utils/relayConfig.ts";
import { fetchSrsClientsForHealth, fetchSrsStreams } from "./utils/srs.ts";

const app = express();
const PORT = readAppConfig().port;
const HOOK_PORT = readAppConfig().hookPort;
app.disable("x-powered-by");
if (readAppConfig().trustProxy > 0)
  app.set("trust proxy", proxyTrust(readAppConfig().trustProxy));
app.use(securityHeaders);
app.use(rejectCrossSiteWrites);

// gzip responses. The /api/config and /api/health JSON for dozens of inputs and
// hundreds of outputs is large and re-fetched by every dashboard client on the 5s poll;
// JSON compresses very well, so this cuts response size and bandwidth sharply.
app.use(
  compression({
    // HLS playlists/segments are latency-sensitive live media; letting a
    // proxy/browser transform or buffer them like normal text/static assets
    // increases the odds of stale manifest reuse and live-edge stalls.
    filter(req, res) {
      if (req.path.startsWith("/hls/")) return false;
      return compression.filter(req, res);
    },
  }),
);
// Room for a bulk create of hundreds of outputs with long destination URLs.
app.use(express.json({ limit: "1mb" }));

function openDatabase(): Db {
  try {
    return createDb();
  } catch (err) {
    if (err instanceof DatabaseSchemaError) {
      console.error(`[server] ${err.message}`);
      process.exit(EXIT_NEEDS_OPERATOR);
    }
    throw err;
  }
}

const db = openDatabase();
const dataDir = path.dirname(readAppConfig().databasePath);
const diagnosticsDir = path.join(dataDir, "diagnostics");
const diagnostics = createDiagnosticsLogger(diagnosticsDir);
// Random per process start, so restarts are unambiguous in the diagnostics
// trail even when the clock or pid repeats.
const instanceId = crypto.randomBytes(4).toString("hex");
const startedAtMs = Date.now();
diagnostics.event("server-started", {
  instanceId,
  version: readAppVersion(),
  pid: process.pid,
  node: process.version,
  // Host facts an incident may hinge on: a kernel change shows up as a new
  // value between two starts, and the ceilings show whether the installer's
  // sysctl file was applied (SRT sockets ask for 12 MB).
  kernel: os.release(),
  ...readUdpBufferCeilings(),
});

// One misbehaving timer, request or callback must not take every output down
// with the process: record the error and keep serving. Startup failures still
// exit through main().catch below.
process.on("unhandledRejection", (reason) => {
  console.error(
    "[server] unhandled promise rejection (process kept running):",
    reason,
  );
  diagnostics.event("unhandled-rejection", { error: errorText(reason) });
});
process.on("uncaughtException", (err) => {
  console.error("[server] uncaught exception (process kept running):", err);
  diagnostics.event("uncaught-exception", { error: errorText(err) });
});

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

const inputState = createInputState();
const rejectedPublishes = createRejectedPublishes();
// The Switcher is a Job, so it is made after the runner that asks whether its stream is ready.
const pipelineSource = createPipelineSource(inputState, (pipelineId) =>
  switcher.stream(pipelineId),
);
const srtRelayService = createSrtRelayService(diagnostics);
const jobs = createJobRunner({
  db,
  pipelineSource,
  diagnostics,
  fetchStreams: fetchSrsStreams,
  fetchClients: fetchSrsClientsForHealth,
  srtRelay: srtRelayService,
});
const sharedEncodes = createSharedEncodes(
  db,
  pipelineSource,
  jobs,
  diagnostics,
);
const outputService = createOutputService(
  db,
  pipelineSource,
  jobs,
  sharedEncodes,
  diagnostics,
);
const resourceUsage = createResourceUsage({
  relayPid: () => srtRelayService.getStats().pid,
});
const previewService = createPreviewService(db, pipelineSource);
const recordings = createRecordings({
  db,
  input: inputState,
  source: pipelineSource,
  jobs,
  dir: path.resolve(mediaDir(readAppConfig().databasePath)),
  diagnostics,
});
const media = createMediaService({
  dir: mediaDir(readAppConfig().databasePath),
  diagnostics,
  usage: mediaUsage(db, recordings),
});
// The Switchers read which inputs publish from the health service, which in turn reads
// what each Switcher carries and reports its status: each is handed the other through a call
// made after both exist.
const switcher = createSwitcher({
  db,
  inputs: {
    isLive: (pipelineId, input) =>
      healthService.pipelineInputs.isLive(pipelineId, input),
    isReady: (pipelineId, input) =>
      healthService.pipelineInputs.isReady(pipelineId, input),
    isProbed: (pipelineId, input) =>
      healthService.pipelineInputs.isProbed(pipelineId, input),
    mismatch: (pipeline) => healthService.pipelineInputs.mismatch(pipeline),
    probeOf: (pipelineId, input) =>
      healthService.pipelineInputs.probeOf(pipelineId, input),
  },
  media,
  urls: localSwitcherUrls,
  jobs,
  diagnostics,
});
const healthService = createHealthService({
  db,
  outputService,
  srtRelayService,
  inputState,
  diagnostics,
  getProcessUsage: resourceUsage.processUsage,
  switcher,
  sharedEncodes,
  recordings,
  media,
});
const keyVaultReporter = createKeyVaultReporter({
  getInstance: () => serverNameOf(db),
  getConfig: () => {
    const { config, problem } = readStoredKeyVault(
      db.getSetting(KEY_VAULT_SETTING),
    );
    if (problem) throw new Error(problem);
    return config;
  },
  db,
  health: healthService,
  diagnostics,
});

const supportBundles = createSupportBundles({
  db,
  getHealth: healthService.getHealth,
  getMetricsHistory: () => resourceUsage.history(),
  getLegHistory: healthService.getLegHistory,
  readVersions,
  diagnostics,
  diagnosticsDir,
  workDir: path.join(dataDir, "support-bundle"),
  env: ffmpegEnv(),
});

// The publish hooks are unauthenticated and trusted, so they live on their own
// loopback-only listener (see main()) — never on the public dashboard port.
const hookApp = express();
hookApp.disable("x-powered-by");
hookApp.use(express.json());
registerPublishHooks(
  hookApp,
  db,
  sharedEncodes,
  rejectedPublishes,
  diagnostics,
);
hookApp.use(jsonErrorHandler);

// Readiness only: the SRS and Goryu units wait on this before starting.
app.get("/api/ready", (_req, res) => {
  res.json({ ok: true });
});

// Unauthenticated routes
registerAuthApi(app, db);

// Auth middleware for all remaining /api/* routes
app.use("/api", requireAuth);

registerConfigApi(app, db);
registerPipelineApi(
  app,
  db,
  outputService,
  sharedEncodes,
  previewService,
  srtRelayService,
  diagnostics,
  switcher,
  healthService,
  recordings,
  media,
);
registerOutputApi(app, db, outputService, sharedEncodes);
registerPreviewApi(app, previewService);
registerMediaApi(app, media, previewService);
registerSettingsApi(
  app,
  db,
  outputService,
  sharedEncodes,
  diagnostics,
  keyVaultReporter,
);
registerVersionApi(app);
resourceUsage.start();
registerMetricsApi(app, resourceUsage);
healthService.registerRoutes(app);
registerSrsLogsApi(app, healthService.getSrsEvents);
registerSupportBundleApi(app, supportBundles);
registerEventsApi(app, db, healthService.getSrsEvents);
registerRejectedPublishesApi(app, rejectedPublishes);

registerHlsRoute(app, previewService);

const publicDir = path.join(import.meta.dirname, "..", "public");

const serveIndexOrRedirect = (
  req: express.Request,
  res: express.Response,
): void => {
  if (checkIsAuthenticated(req)) {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(path.join(publicDir, "index.html"));
  } else {
    res.redirect("/login");
  }
};

app.get("/", serveIndexOrRedirect);
app.get("/index.html", serveIndexOrRedirect);

app.get("/login", (req, res) => {
  if (checkIsAuthenticated(req)) {
    res.redirect("/");
  } else {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(path.join(publicDir, "login.html"));
  }
});

app.use(
  "/",
  express.static(publicDir, {
    setHeaders(res, filePath) {
      if (filePath.endsWith(".js") || filePath.endsWith(".css")) {
        // These bundles are generated outside git and can change while
        // the release version stays the same. Do not let a browser or
        // reverse proxy keep an old module graph after deployment.
        res.setHeader(
          "Cache-Control",
          "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, s-maxage=0",
        );
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
        res.setHeader("Surrogate-Control", "no-store");
      }
    },
  }),
);

app.use(jsonErrorHandler);

// The repo ships a public default passphrase for dev, and an empty one disables
// the SRT handshake check. Neither is acceptable on a production host; say so
// loudly (visible in journald) rather than refuse to start a live-event server.
function warnOnWeakSrtPassphrase(): void {
  if (process.env.NODE_ENV !== "production") return;
  try {
    const passphrase = readRelayConfig().passphrase;
    if (!passphrase || passphrase === "bunryu-default-srt-passphrase") {
      console.warn(
        `[security] SRT passphrase in goryu.json is ${passphrase ? "the public default" : "empty"}: anyone can publish SRT to this server if they guess a stream key`,
      );
      diagnostics.event("weak-srt-passphrase", { empty: !passphrase });
    }
  } catch (error) {
    console.warn("[security] could not check the SRT passphrase:", error);
  }
}

// A missing or incomplete ffmpeg build otherwise shows up only as every output
// failing; say so once at startup. Not fatal: ingest and the dashboard still work.
async function reportFfmpegCheck(): Promise<void> {
  const { ffmpegPath, ffprobePath } = readAppConfig();
  const result = await checkFfmpeg(ffmpegPath, ffprobePath);
  diagnostics.event("ffmpeg-check", { ffmpegPath, ffprobePath, ...result });
  if (result.ok) {
    console.log(
      `[ffmpeg] ${ffmpegPath} ${result.version ?? "(unknown version)"} has every needed feature`,
    );
  } else if (result.error) {
    console.error(
      `[ffmpeg] ${result.error}; outputs, previews and probes will fail`,
    );
  } else {
    console.error(
      `[ffmpeg] ${ffmpegPath} ${result.version ?? ""} is missing: ${result.missing.join(", ")}; outputs that need them will fail`,
    );
  }
}

async function main(): Promise<void> {
  // Must finish before listen(): seeds the initial password hash (only if the
  // database has none) and loads persisted sessions, which the auth middleware
  // consults on every request.
  await initializePassword(db, readAppConfig().dashboardPassword);

  warnOnWeakSrtPassphrase();
  void reportFfmpegCheck();
  healthService.start();
  // After the health service: a Switcher runs on what its polls see publishing. One a previous
  // instance left would hold its pipeline's key, so those are asked to end first.
  killOrphanedSwitchers(diagnostics);
  killOrphanedRecordings(diagnostics);
  // After the health service: a report needs its first poll. Off until Key Vault is set up in Settings.
  keyVaultReporter.start();

  // Hooks first: /api/ready (what SRS and Goryu wait for) must not answer before the
  // hook listener can. A hook-port failure is fatal on purpose — without it both
  // would reject every publish.
  await new Promise<void>((resolve, reject) => {
    const server = hookApp.listen(HOOK_PORT, "127.0.0.1", () => {
      console.log(
        `[server] publish hooks listening on http://127.0.0.1:${HOOK_PORT}`,
      );
      resolve();
    });
    server.once("error", reject);
  });
  // Express 5 hands a listen error (EADDRINUSE) only to this callback; ignoring
  // it would leave the process up with no dashboard, which systemd never
  // restarts. Exit instead, like a hook-port failure.
  await new Promise<void>((resolve, reject) => {
    app.listen(PORT, (err?: Error) => {
      if (err) {
        reject(err);
        return;
      }
      console.log(`[server] listening on http://0.0.0.0:${PORT}`);
      resolve();
    });
  });
}

const DIAGNOSTICS_FLUSH_TIMEOUT_MS = 2000;

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, killing media jobs`);
  // A throwing step must not leave the others (and the exit) undone: the
  // uncaughtException handler would keep the process alive, ignoring a second signal.
  const step = <T>(name: string, fn: () => T): T | undefined =>
    runLogged(`shutdown-${name}`, fn, diagnostics);
  const killedJobIds = step("jobs", () => jobs.shutdown()) ?? [];
  step("key-vault", () => keyVaultReporter.shutdown());
  step("health", () => healthService.shutdown());
  step("resourceUsage", () => resourceUsage.stop());
  step("relay", () => srtRelayService.shutdown());
  step("preview", () => previewService.shutdown());
  step("support-bundle", () => supportBundles.shutdown());
  // The killed Jobs' exit handlers never run before process.exit, so this
  // one record stands in for their ffmpeg-exited events.
  diagnostics.event("server-shutdown", {
    instanceId,
    signal,
    uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
    killedJobIds,
  });
  flushDiagnosticsAndExit(0);
}

function flushDiagnosticsAndExit(code: number): void {
  const timeout = new Promise((resolve) =>
    setTimeout(resolve, DIAGNOSTICS_FLUSH_TIMEOUT_MS),
  );
  void Promise.race([diagnostics.close(), timeout]).then(() =>
    process.exit(code),
  );
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

main().catch((err) => {
  // No password to seed the database with: only an operator can fix that, so
  // exit 78 and stay down (see EXIT_NEEDS_OPERATOR) instead of restarting.
  const needsOperator = err instanceof MissingInitialPasswordError;
  if (needsOperator) console.error(`[server] ${err.message}`);
  else console.error("Fatal startup error:", err);
  diagnostics.event("server-start-failed", {
    instanceId,
    error: errorText(err),
  });
  flushDiagnosticsAndExit(needsOperator ? EXIT_NEEDS_OPERATOR : 1);
});
