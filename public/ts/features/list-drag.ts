// Drag-and-drop reordering, shared by the pipeline list (pipeline-list.ts) and the outputs
// list (render.ts).
//
// The pipeline list and outputs list are rebuilt (innerHTML) on every 5s
// poll tick regardless of whether anything changed, which would yank a
// dragged element out from under the user mid-gesture. While a drag is in
// progress, renderPipelineList/renderOutputsList skip rebuilding entirely —
// their module-level `dragging…El` refs double as that "don't touch the DOM
// right now" flag, and are always cleared by the drag's `dragend`, which
// the browser guarantees fires whether the drop succeeded or was cancelled.
import { state } from "../core/state.ts";
import type { LayoutOrderEntry } from "../types.ts";

// The order actually being displayed right now (post drag-and-drop, or as
// last loaded from the server) — the baseline `persist*Order` helpers below
// patch one dimension of before writing back, so an in-flight drag on one
// pipeline's outputs doesn't clobber another pipeline's already-saved order.
export function currentLayoutOrder(): LayoutOrderEntry[] {
  return state.pipelines.map((p) => ({
    id: Number(p.id),
    outs: p.outs.map((o) => Number(o.id)),
  }));
}

// Moves the dragged row before or after the one under the pointer, by its upper or lower half.
export function insertAtPointer(
  e: DragEvent,
  dragged: HTMLElement,
  over: HTMLElement,
): void {
  const rect = over.getBoundingClientRect();
  const before = e.clientY < rect.top + rect.height / 2;
  over.parentElement?.insertBefore(
    dragged,
    before ? over : over.nextElementSibling,
  );
}

// Ended with Esc or outside the list: nothing is saved, and the list is drawn as it was.
export const dragCancelled = (e: DragEvent): boolean =>
  e.dataTransfer?.dropEffect === "none";
