import type { Express } from "express";
import type { Db, PipelineInput } from "../types.ts";
import { ENCODINGS } from "../utils/ffmpeg.ts";
import { inputStreamName } from "../utils/inputKeys.ts";
import {
  KEY_VAULT_SETTING,
  publicKeyVaultConfig,
  readStoredKeyVault,
} from "../utils/keyVaultConfig.ts";
import { readRelayConfig } from "../utils/relayConfig.ts";
import { sharedEncodeIds } from "../utils/renditions.ts";
import { rtmpPublishUrl, srtPublishUrl } from "../utils/srs.ts";
import { srtPassphrasePending } from "../utils/srtPassphrase.ts";

// Defensive parse for a value the UI wrote via /api/settings/layout-order —
// never throws, since a blank/corrupt value should just mean "no custom
// order yet", not a broken config load.
function parseLayoutOrder(
  raw: string | null,
): { id: number; outs: number[] }[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];

    const order: { id: number; outs: number[] }[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (!Number.isInteger(row.id)) return [];
      if (
        !Array.isArray(row.outs) ||
        !row.outs.every((o) => Number.isInteger(o))
      ) {
        return [];
      }
      order.push({ id: row.id as number, outs: row.outs as number[] });
    }
    return order;
  } catch {
    return [];
  }
}

// The name the operator gave this server in Settings. It is also how the Key Vault
// reports name this server, so a rename shows up there with the next report.
export function serverNameOf(db: Pick<Db, "getSetting">): string {
  return db.getSetting("serverName") ?? "Bunryu";
}

// Temporary: whether the dashboard offers backup input, recording and Media (see
// api/settings.ts). On unless
// the operator turned it off.
export const BACKUP_INPUT_OPTION_SETTING = "backupInputOption";

const backupInputOptionOf = (db: Pick<Db, "getSetting">): boolean =>
  db.getSetting(BACKUP_INPUT_OPTION_SETTING) !== "false";

export function registerConfigApi(app: Express, db: Db): void {
  app.get("/api/config", (_req, res) => {
    const srtPassphrase = readRelayConfig().passphrase || null;
    // Empty until the operator sets it (the dashboard then asks for it); the
    // publish URLs fall back to localhost meanwhile.
    const publicHost = db.getSetting("publicHost") ?? "";
    const host = publicHost || "localhost";
    const inputPublishUrls = (streamKey: string, input: PipelineInput) => {
      const name = inputStreamName(streamKey, input);
      return {
        rtmpPublishUrl: rtmpPublishUrl(name, host),
        srtPublishUrl: srtPublishUrl(name, host, srtPassphrase),
        rtmpPublishUrlLocal: rtmpPublishUrl(name, "localhost"),
        srtPublishUrlLocal: srtPublishUrl(name, "localhost", srtPassphrase),
      };
    };
    const pipelines = db.listPipelines().map((p) => ({
      ...p,
      rtmpPublishUrl: rtmpPublishUrl(p.streamKey, host),
      srtPublishUrl: srtPublishUrl(p.streamKey, host, srtPassphrase),
      // Pipeline-to-pipeline restream destinations stay on this same server,
      // so route them over localhost instead of bouncing off the public host.
      rtmpPublishUrlLocal: rtmpPublishUrl(p.streamKey, "localhost"),
      srtPublishUrlLocal: srtPublishUrl(
        p.streamKey,
        "localhost",
        srtPassphrase,
      ),
      // Where encoders publish a backup pipeline's two inputs (refused while backup is off).
      inputs: {
        main: inputPublishUrls(p.streamKey, "main"),
        backup: inputPublishUrls(p.streamKey, "backup"),
      },
    }));
    const outputs = db.listOutputs();
    const encodeIds = sharedEncodeIds(outputs);
    res.json({
      configRev: db.getConfigRev(),
      pipelines,
      // `sharedEncodeId` is worked out here, so the dashboard has no copy of the rule.
      outputs: outputs.map((o) => ({
        ...o,
        sharedEncodeId: encodeIds.get(o.id) ?? null,
      })),
      groups: db.listPipelineGroups(),
      encodings: Object.keys(ENCODINGS),
      serverName: serverNameOf(db),
      srtPassphrase,
      // A reset is written to the file but Goryu runs the old one until it restarts.
      srtPassphrasePending: srtPassphrasePending(),
      publicHost,
      backupInputOption: backupInputOptionOf(db),
      // The Key Vault link without its secrets.
      keyVault: publicKeyVaultConfig(
        readStoredKeyVault(db.getSetting(KEY_VAULT_SETTING)).config,
      ),
      layoutOrder: parseLayoutOrder(db.getSetting("layoutOrder")),
    });
  });
}
