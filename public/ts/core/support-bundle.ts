// The Server Logs button that downloads the support bundle (GLOSSARY.md), without the DOM.
//
// Fetched rather than left to a plain link, so the button knows when the download ends, the
// server's refusal can be shown, and a broken download is never saved: the whole body must
// arrive before it is a file. The browser holds it until then, outside the page's script heap
// (a bundle is normally a few MB).

export interface SupportBundleDownloadDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  save: (file: Blob, name: string) => void;
  setBusy: (busy: boolean) => void;
  showError: (message: string) => void;
  toLogin: () => void;
}

export function createSupportBundleDownload(deps: SupportBundleDownloadDeps): {
  start(): Promise<void>;
  cancel(): void;
} {
  // Set while a download is under way.
  let active: AbortController | null = null;

  // No time limit: preparing takes up to a minute and a large bundle longer to send. The
  // server ends one that stops moving, which fails the read here.
  async function download(signal: AbortSignal): Promise<void> {
    let answered = false;
    try {
      const res = await deps.fetch("/api/support-bundle", { signal });
      answered = true;
      if (res.status === 401) return deps.toLogin();
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const error =
          typeof body === "object" && body !== null && "error" in body
            ? body.error
            : null;
        deps.showError(
          typeof error === "string" && error
            ? error
            : `Support bundle download failed: HTTP ${res.status}`,
        );
        return;
      }
      // The server always names the file. Anything else is not a bundle.
      const name = /filename="([^"]+)"/.exec(
        res.headers.get("Content-Disposition") ?? "",
      )?.[1];
      if (!name) {
        await res.body?.cancel();
        deps.showError("The server's answer was not a support bundle.");
        return;
      }
      const file = await res.blob();
      if (!signal.aborted) deps.save(file, name);
    } catch {
      if (signal.aborted) return;
      deps.showError(
        answered
          ? "The support bundle download broke off, so nothing was saved. Try again."
          : "Could not download the support bundle: no answer from the server.",
      );
    }
  }

  return {
    async start() {
      if (active) return;
      const controller = new AbortController();
      active = controller;
      deps.setBusy(true);
      try {
        await download(controller.signal);
      } finally {
        active = null;
        deps.setBusy(false);
      }
    },
    cancel() {
      active?.abort();
    },
  };
}
