import { getUrlParam } from "../core/utils.ts";
import { stopCurrentPreview } from "./preview.ts";

export type View = "status" | "logs" | "media" | "settings";
const VIEWS: readonly View[] = ["status", "logs", "media", "settings"];

// The view the URL names; null on a pipeline and on the Overview.
export function openView(): View | null {
  const named = getUrlParam("view");
  return VIEWS.find((view) => view === named) ?? null;
}

// Opens a pipeline, a view, or with null the Overview: always one of them, so the URL never
// names two. The player goes with the page it was on. The caller draws the page, with a refresh.
export function showPage(
  page: { pipeline: string } | { view: View } | null,
): void {
  void stopCurrentPreview();
  const url = new URL(window.location.href);
  url.searchParams.delete("p");
  url.searchParams.delete("view");
  if (page && "pipeline" in page) url.searchParams.set("p", page.pipeline);
  else if (page) url.searchParams.set("view", page.view);
  window.history.replaceState({}, "", url);
}
