import type { Express } from "express";
import type { SupportBundles } from "../services/supportBundle.ts";

export function registerSupportBundleApi(
  app: Express,
  bundles: Pick<SupportBundles, "send">,
): void {
  app.get("/api/support-bundle", async (_req, res) => {
    if (await bundles.send(res)) return;
    res.status(409).json({
      error:
        "A support bundle is already being prepared or downloaded. Try again when it is done.",
    });
  });
}
