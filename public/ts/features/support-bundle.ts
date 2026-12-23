// The DOM half of core/support-bundle.ts. The button is in the static markup, outside what
// Server Logs redraws, so its busy state stays put.

import { showError } from "../core/api.ts";
import { createSupportBundleDownload } from "../core/support-bundle.ts";

// Long enough for the browser to have read the file before its URL is revoked.
const REVOKE_AFTER_MS = 60_000;

const download = createSupportBundleDownload({
  fetch: (url, init) => fetch(url, init),
  save(file, name) {
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  },
  setBusy(busy) {
    const button = document.getElementById(
      "support-bundle-btn",
    ) as HTMLButtonElement | null;
    const label = document.getElementById("support-bundle-label");
    if (!button || !label) return;
    button.disabled = busy;
    label.textContent = busy
      ? "Preparing support bundle…"
      : "Download support bundle";
  },
  showError,
  toLogin: () => {
    window.location.href = "/login";
  },
});

// Leaving the page cancels it, also when the browser keeps the page for the Back button.
window.addEventListener("pagehide", () => download.cancel());

export const downloadSupportBundle = (): Promise<void> => download.start();
