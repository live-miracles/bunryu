import { matchesName } from "./overview-filter.ts";

// The Outputs list's filter box and All / Active / Issues tabs. Pure
// functions, so the DOM-bound render code stays thin.

// The tabs: Issues keeps an output with an error, a warning or advice
// (outputHasIssue in core/problems.ts), Active one that is active (outputIsActive).
export type OutputsFilter = "all" | "active" | "issues";

export type OutputFacts = { hasIssue: boolean; active: boolean };

// The name or the destination contains the query (case-insensitive), and the
// output is in the tab.
export function matchesOutputFilter(
  output: { name: string; url: string | null },
  facts: OutputFacts,
  query: string,
  filter: OutputsFilter,
): boolean {
  if (filter === "issues" && !facts.hasIssue) return false;
  if (filter === "active" && !facts.active) return false;
  return matchesName(query, output.name, output.url ?? "");
}

// The tabs, each with how many outputs it keeps (the search box left out, as on the
// Overview).
export function outputTabsHtml(
  filter: OutputsFilter,
  rows: readonly OutputFacts[],
): string {
  const tab = (key: OutputsFilter, label: string, count: number): string => {
    const on = key === filter;
    return `<a role="tab" data-click="outputs-filter" data-outputs-filter="${key}" aria-selected="${on}" class="tab gap-1 ${on ? "tab-active" : ""}">${label} <span class="badge badge-xs badge-ghost">${count}</span></a>`;
  };
  return [
    tab("all", "All", rows.length),
    tab("active", "Active", rows.filter((r) => r.active).length),
    tab("issues", "Issues", rows.filter((r) => r.hasIssue).length),
  ].join("");
}

// Badges for the counts above; the zero ones are left out, and "shown of total"
// is added while a filter hides outputs.

// The empty list left by a filter, saying which filter hid everything.
export function noMatchingOutputsText(
  query: string,
  filter: OutputsFilter,
): string {
  const q = query.trim();
  const what = {
    all: "outputs",
    active: "active outputs",
    issues: "outputs with issues",
  }[filter];
  return q ? `No ${what} match “${q}”.` : `No ${what}.`;
}
