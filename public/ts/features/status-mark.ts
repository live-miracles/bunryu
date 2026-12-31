import type { InputStatus, OutStatus } from "../core/status.ts";

// A status drawn by shape as well as colour (`.mark` in input.css), so it reads without telling
// colours apart and from across a room: a disc is good, a triangle a warning, a cross a failure
// and a ring off. `notice` adds the yellow outline of advice (core/output-advice.ts), which is
// not a status.
export function statusMarkHtml(
  status: OutStatus | InputStatus,
  options: { notice?: boolean; square?: boolean; classes?: string } = {},
): string {
  const classes = [
    "mark",
    `mark-${status}`,
    options.square ? "mark-square" : "",
    options.notice ? "mark-notice" : "",
    options.classes ?? "",
  ].filter(Boolean);
  return `<div aria-label="status" class="${classes.join(" ")}"></div>`;
}
