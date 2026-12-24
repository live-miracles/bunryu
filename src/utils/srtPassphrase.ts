import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getRelayConfigPath,
  normalizeRelayConfig,
  readRelayConfig,
  readRelayPassphraseOnDisk,
} from "./relayConfig.ts";

const PASSPHRASE_LENGTH = 32;
const ALPHANUMERIC =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// 32 random characters, alphanumeric like the installer's, so they need no encoding in a
// publish URL; SRT wants 10-79 characters. 62 divides 248, so
// taking each byte modulo 62 below the cut-off of 248 has no bias.
export function generateSrtPassphrase(): string {
  let out = "";
  while (out.length < PASSPHRASE_LENGTH) {
    for (const byte of crypto.randomBytes(PASSPHRASE_LENGTH)) {
      if (byte < 248 && out.length < PASSPHRASE_LENGTH) {
        out += ALPHANUMERIC[byte % ALPHANUMERIC.length];
      }
    }
  }
  return out;
}

export function replaceRelayPassphrase(
  json: string,
  passphrase: string,
): string {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("goryu.json is not a JSON object");
  }
  // The other keys stay as written. A file from before publish_hook gets it here.
  const { publish_hook } = normalizeRelayConfig(parsed);
  return JSON.stringify(
    { ...parsed, passphrase, publish_hook },
    null,
    4,
  ).concat("\n");
}

// Temp file in the same directory, then rename: a reader (Goryu starting at the
// wrong moment) sees the old file or the new one, never half of one. The mode and
// owner of the original carry over. The mode is set with chmod, which the service's
// UMask=0077 does not cut: Goryu runs as another user and reads through the group.
function writeFileAtomic(file: string, content: string): void {
  const stat = fs.statSync(file);
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, stat.mode & 0o777);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// Goryu reads its file only at startup, so the new value takes effect when it restarts.
export function writeSrtPassphrase(passphrase: string): void {
  const file = getRelayConfigPath();
  writeFileAtomic(
    file,
    replaceRelayPassphrase(fs.readFileSync(file, "utf8"), passphrase),
  );
}

// True when the file now holds a different passphrase than the app read at startup, i.e.
// a reset is waiting for Goryu to restart (with the host or the container, which restarts
// the app too and clears it). Never throws: a file that can't be read is logged and
// reported as not pending, so /api/config keeps working.
export function srtPassphrasePending(): boolean {
  try {
    return readRelayPassphraseOnDisk() !== readRelayConfig().passphrase;
  } catch (err) {
    console.warn(
      "[settings] could not check for a pending SRT passphrase reset:",
      err,
    );
    return false;
  }
}
