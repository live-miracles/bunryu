export function setInnerText(id: string, val: unknown): void {
  const el = document.getElementById(id);
  if (el) el.textContent = String(val ?? "");
}

// Sets a count badge's text and hides it entirely when the count is zero,
// rather than showing an empty "0" pill.
export function setBadgeCount(id: string, count: number): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = String(count);
  el.classList.toggle("hidden", count === 0);
}

// Escape a string for interpolation into HTML built with template literals.
// Safe for both text content and double-quoted attribute values. Must be
// applied to every user- or publisher-controlled string (pipeline/output
// names, ffprobe track metadata, URLs, error output) before it reaches
// innerHTML.
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The fields of an edit form that differ from what it opened with: all that a save sends, so
// it cannot undo a change made elsewhere meanwhile.
export function changedFields<T extends object>(
  opened: T,
  form: T,
): Partial<T> {
  const changed: Partial<T> = {};
  for (const key in form) {
    if (form[key] !== opened[key]) changed[key] = form[key];
  }
  return changed;
}

export function getUrlParam(key: string): string | null {
  return new URLSearchParams(window.location.search).get(key);
}

export const LOW_BITRATE_KBPS = 200;

// CSS variables (input.css), so the colours follow the light and dark themes.
export const STATUS_COLOR_GOOD = "var(--dot-ok)";
export const STATUS_COLOR_WARN = "var(--dot-warn)";
export const STATUS_COLOR_ERROR = "var(--dot-bad)";
export const STATUS_COLOR_OFF = "var(--dot-off)";

// The dashboard's number rule: one decimal under 10, whole numbers from 10 up
// (a value that rounds up to 10.0 counts as 10).
export function fmtUnder10(value: number): string {
  return Math.round(value * 10) / 10 < 10
    ? value.toFixed(1)
    : String(Math.round(value));
}

// ffmpeg CPU as % of one core; copy outputs sit at 0.5-3%.
export function formatCpuPercent(percent: number): string {
  return `${fmtUnder10(percent)}%`;
}

export function formatBitrate(kbps: number | null): string {
  if (kbps === null) return "—";
  if (kbps >= 1_000_000) return `${fmtUnder10(kbps / 1_000_000)} Gbps`;
  if (kbps >= 999.5) return `${fmtUnder10(kbps / 1000)} Mbps`;
  return `${fmtUnder10(kbps)} kbps`;
}

// Y-axis tick label for a bitrate chart. The unit comes from the chart's peak
// so every tick shares it ("50k" … "200k", or "0.25M" … "1M"), and ticks stay
// distinct however small the traffic is.
export function formatBitrateAxis(kbps: number, peakKbps: number): string {
  if (kbps === 0) return "0";
  const mega = peakKbps >= 1000;
  return `${Number((mega ? kbps / 1000 : kbps).toFixed(2))}${mega ? "M" : "k"}`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${fmtUnder10(bytes / 1024 ** 3)} GB`;
  if (bytes >= 1024 ** 2) return `${fmtUnder10(bytes / 1024 ** 2)} MB`;
  return `${fmtUnder10(bytes / 1024)} KB`;
}

// Shared formatter for millisecond durations (RTT, negotiated latency,
// receive/send buffer occupancy): the dashboard's number rule.
// What the fmt* helpers show for a value the source did not report.
export const NO_VALUE = "—";

export function fmtMs(ms: number | null | undefined): string {
  return ms != null ? `${fmtUnder10(ms)} ms` : NO_VALUE;
}

// For a value already expressed in Mb/s (relay bandwidth/rate fields), as
// opposed to formatBitrate above which takes raw kb/s.
export function fmtMbpsValue(v: number | null | undefined): string {
  return v != null ? formatBitrate(v * 1000) : NO_VALUE;
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1_000_000)
    return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function fmtLossRexmitDrop(
  loss: number | null | undefined,
  rexmit: number | null | undefined,
  drop: number | null | undefined,
): string {
  return `${loss != null ? formatCompactCount(loss) : "—"} / ${rexmit != null ? formatCompactCount(rexmit) : "—"} / ${drop != null ? formatCompactCount(drop) : "—"}`;
}

export function formatUptime(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${sec}s` : `${sec}s`;
}

export function formatLocalTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour12: false });
}

// How long before `nowMs` something happened: "just now", "40 s ago", "5 min ago",
// "3 h ago", "2 d ago". A clock time alone does not say whether it is stale; the exact
// time stays in the element's title.
export function formatAgo(ts: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

export function formatLocalDateTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

export function formatClockTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
}

// Replaces el's HTML on a periodic re-render without losing the horizontal
// scroll position of its tables (mobile). Scrollers are matched by index; if
// their number changed (a section appeared or disappeared) nothing is restored.
export function setHtmlKeepScroll(el: HTMLElement, html: string): void {
  const before = Array.from(
    el.querySelectorAll<HTMLElement>(".overflow-x-auto"),
  );
  const positions = before.map((scroller) => scroller.scrollLeft);
  el.innerHTML = html;
  const after = Array.from(
    el.querySelectorAll<HTMLElement>(".overflow-x-auto"),
  );
  if (after.length !== positions.length) return;
  after.forEach((scroller, i) => {
    scroller.scrollLeft = positions[i];
  });
}

// Disables a button and shows a spinner while an async action runs, so the
// user gets immediate feedback even when the server takes a moment to respond.
// One button serves every pipeline or output its place can show, so a click can come while it is
// still busy with another one's change. An action whose result decides how the button looks
// draws it after this, which puts the old look back.
export async function withBusy(
  btn: HTMLButtonElement | null | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  if (!btn) {
    await fn();
    return;
  }
  if (btn.dataset.busy === "1") {
    showNotice(
      "The previous change is still being saved. Try again.",
      "warning",
    );
    return;
  }
  btn.dataset.busy = "1";
  const original = btn.innerHTML;
  const wasDisabled = btn.disabled;
  btn.disabled = true;
  btn.innerHTML = '<span class="loading loading-spinner loading-xs"></span>';
  try {
    await fn();
  } finally {
    // Only restore if the button is still in the DOM (it may have been
    // re-rendered or removed by the refresh that the action triggered).
    if (btn.isConnected) {
      btn.innerHTML = original;
      btn.disabled = wasDisabled;
      delete btn.dataset.busy;
    }
  }
}

// For a form that closes once it is saved: closes the dialog unless it was closed meanwhile, as
// it may show another pipeline's or output's form by then.
export function dialogCloser(dialog: HTMLDialogElement): () => void {
  let closed = false;
  dialog.addEventListener("close", () => (closed = true), { once: true });
  return () => {
    if (!closed) dialog.close();
  };
}

// Briefly reveals a green checkmark next to a Save button as confirmation,
// then hides it again. Safe to call repeatedly in quick succession.
export function flashSaveSuccess(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("hidden");
  const existingTimer = Number(el.dataset.flashTimer);
  if (existingTimer) window.clearTimeout(existingTimer);
  el.dataset.flashTimer = String(
    window.setTimeout(() => el.classList.add("hidden"), 1000),
  );
}

// A modal dialog is in the browser's top layer, above any z-index. The notice is a
// popover, which joins the top layer later and so shows above an open dialog.
let copiedNoticeTimer: number | undefined;
function showCopiedNotice(
  message = "Copied",
  durationMs = 1500,
  tone: "success" | "warning" = "success",
): void {
  const el = document.getElementById("copied-notification");
  if (!el) return;
  const text = document.getElementById("copied-notification-text");
  if (text) text.textContent = message;
  el.classList.toggle("alert-success", tone === "success");
  el.classList.toggle("alert-warning", tone === "warning");
  el.classList.remove("hidden");
  try {
    el.showPopover?.();
  } catch {
    /* already showing */
  }
  window.clearTimeout(copiedNoticeTimer);
  copiedNoticeTimer = window.setTimeout(() => {
    try {
      el.hidePopover?.();
    } catch {
      /* already hidden */
    }
    el.classList.add("hidden");
  }, durationMs);
}

// A short message at the bottom of the screen (a paste's result), longer than "Copied" so
// it can be read. Green by default, yellow for a warning.
export function showNotice(
  message: string,
  tone: "success" | "warning" = "success",
): void {
  showCopiedNotice(message, 5000, tone);
}

// Over plain HTTP a browser has no clipboard API, so Copy goes through a selected text box.
// It has to be inside the open dialog, if there is one: the rest of the page cannot be
// selected then. Returns whether the browser copied.
function copyThroughSelection(text: string): boolean {
  const focused = document.activeElement as HTMLElement | null;
  const box = document.createElement("textarea");
  box.value = text;
  box.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
  (document.querySelector("dialog[open]") ?? document.body).appendChild(box);
  box.focus();
  box.select();
  try {
    return document.execCommand("copy");
  } finally {
    box.remove();
    focused?.focus();
  }
}

export async function copyText(text: string): Promise<void> {
  let copied = false;
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      copied = true;
    } else {
      copied = copyThroughSelection(text);
    }
  } catch {
    // Reported below.
  }
  if (copied) showCopiedNotice();
  else showNotice("Could not copy: the browser refused.", "warning");
}

// The clipboard's text for a Paste button, or null when the operator cancels. A page may read
// the clipboard only over HTTPS or localhost, and with permission; otherwise a dialog asks
// for a paste by hand, which needs neither.
export async function readClipboard(): Promise<string | null> {
  try {
    if (navigator.clipboard) return await navigator.clipboard.readText();
  } catch {
    // Refused: ask for a paste by hand.
  }
  return pasteDialog();
}

// Resolves as soon as something is pasted into its box. The box is emptied on closing, as a
// copy holds destination keys.
function pasteDialog(): Promise<string | null> {
  const dialog = document.getElementById(
    "paste-modal",
  ) as HTMLDialogElement | null;
  const box = document.getElementById(
    "paste-modal-input",
  ) as HTMLTextAreaElement | null;
  if (!dialog || !box || dialog.open) return Promise.resolve(null);

  return new Promise((resolve) => {
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text");
      if (!text) return;
      event.preventDefault();
      box.value = text;
      dialog.close("confirm");
    };
    box.value = "";
    box.addEventListener("paste", onPaste);
    dialog.returnValue = "cancel";
    dialog.addEventListener(
      "close",
      () => {
        box.removeEventListener("paste", onPaste);
        resolve(dialog.returnValue === "confirm" ? box.value : null);
        box.value = "";
      },
      { once: true },
    );
    dialog.showModal();
    box.focus();
  });
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  // Styles the confirm button as destructive (red) instead of the accent colour.
  danger?: boolean;
}

// Styled replacement for window.confirm(). Resolves true only when the user
// presses the confirm button; Cancel, Escape and a backdrop click all resolve
// false. A call made while a confirmation is already open resolves false.
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  const dialog = document.getElementById(
    "confirm-modal",
  ) as HTMLDialogElement | null;
  const okBtn = document.getElementById("confirm-modal-ok");
  const cancelBtn = document.getElementById("confirm-modal-cancel");
  if (!dialog || !okBtn || !cancelBtn) return Promise.resolve(false);
  if (dialog.open) return Promise.resolve(false);

  setInnerText("confirm-modal-title", opts.title);
  setInnerText("confirm-modal-message", opts.message);
  okBtn.textContent = opts.confirmLabel ?? "Confirm";
  okBtn.classList.toggle("btn-error", !!opts.danger);
  okBtn.classList.toggle("btn-accent", !opts.danger);

  return new Promise((resolve) => {
    dialog.returnValue = "cancel";
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      {
        once: true,
      },
    );
    dialog.showModal();
    // Destructive confirmations default focus to Cancel so a stray Enter is safe.
    (opts.danger ? cancelBtn : okBtn).focus();
  });
}
