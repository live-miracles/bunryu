import { healthNowMs } from "../core/state.ts";
import {
  type InputStatus,
  type OutStatus,
  type StatusIssue,
  statusColor,
} from "../core/status.ts";
import { escapeHtml, formatAgo, formatLocalDateTime } from "../core/utils.ts";

export type { StatusIssue };

type Status = InputStatus | OutStatus;

// The hover text of the pipeline list's two-half status dot: each half has a heading, then
// what is wrong with it, or why nothing is. The input's stats card and a shared encode row list
// their problems themselves instead.

export const ICON_INFO = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`;

// An info icon at the end of an error or warning line; the advice (see core/hints.ts) is in
// its hover/focus tooltip, so it does not make the card taller.
export function hintIconHtml(hint: string | null | undefined): string {
  return hint
    ? `<span class="js-tooltip inline-flex shrink-0 opacity-50 hover:opacity-100" tabindex="0" aria-label="Hint: ${escapeHtml(hint)}">${ICON_INFO}<div class="js-tooltip-content hidden"><div class="max-w-xs text-xs leading-snug whitespace-normal">Hint: ${escapeHtml(hint)}</div></div></span>`
    : "";
}

// `withHints`: each issue's hint behind an info icon at the end of its line. The hover text of
// a status dot has none (it is for what is wrong); a card and the Overview's issues line do.
export function issueLinesHtml(
  issues: StatusIssue[],
  withHints = false,
): string {
  return issues
    .map((issue) => {
      const cls = issue.severity === "error" ? "text-error" : "text-warning";
      const since = issue.sinceMs
        ? ` <span class="text-muted" title="${formatLocalDateTime(issue.sinceMs)}">since ${formatAgo(issue.sinceMs, healthNowMs())}</span>`
        : "";
      const icon =
        withHints && issue.hint ? ` ${hintIconHtml(issue.hint)}` : "";
      return `<div class="${cls} text-xs leading-snug">${escapeHtml(issue.message)}${since}${icon}</div>`;
    })
    .join("");
}

const DOT_DIVIDER = "transparent";

// A circle or square split in two with a thin divider: left half, right half.
function splitDotGradient(leftColor: string, rightColor: string): string {
  return `linear-gradient(90deg, ${leftColor} 0 45%, ${DOT_DIVIDER} 45% 55%, ${rightColor} 55% 100%)`;
}

// The two-half dot. `attributes` must already be escaped.
export function splitDotHtml(
  left: Status,
  right: Status,
  attributes = "",
  classes = "",
): string {
  return `<div class="split-dot ${classes}" style="background-image:${splitDotGradient(statusColor(left), statusColor(right))}" ${attributes}></div>`;
}

export interface StatusHalf {
  label: string;
  issues: StatusIssue[];
  // Whether this half has anything to report on; an inactive half with no issues
  // says `off` instead of `ok`.
  active: boolean;
  ok: string;
  off: string;
}

function halfHtml(half: StatusHalf): string {
  const body =
    half.issues.length > 0
      ? issueLinesHtml(half.issues)
      : `<div class="text-xs leading-snug opacity-70">${escapeHtml(half.active ? half.ok : half.off)}</div>`;
  return `<div class="text-xs leading-snug font-semibold mb-0.5">${escapeHtml(half.label)}</div>${body}`;
}

// `idle`: one line instead of the halves, for something that is switched off on
// purpose, where "nothing wrong" is the whole story.
export function renderStatusTooltip(
  left: StatusHalf,
  right: StatusHalf,
  idle?: string,
): string {
  if (idle)
    return `<div class="text-xs leading-snug opacity-70">${escapeHtml(idle)}</div>`;
  return `${halfHtml(left)}<div class="mt-1">${halfHtml(right)}</div>`;
}
