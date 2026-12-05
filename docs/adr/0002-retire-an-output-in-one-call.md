# An output is retired in one call before its row is deleted

Status: accepted, 2026-10-30

Stopping an output that is about to be deleted has an order that is easy to get wrong. When a process exits, its close handler restarts it, or schedules a retry, if the output's desired state is still `running`. So the desired state must be set to stopped before the process is killed, the exit awaited, and any retry or prompt restart the exit left behind dropped afterwards. The sequence was written out by hand in five places (deleting an output, clearing a pipeline's outputs, deleting a pipeline, and removing a shared encode, twice) before it became `OutputService.retire()`, which is now the only way to do it. `clearRetryState` is no longer exposed, so a caller cannot rebuild the sequence from parts and leave one out.

The same order for an output that stays (a person's Start or Stop, the destination policy, the shared-encode reconciler) lives in `services/outputDesiredState.ts`: `wantRunning` and `wantStopped` write the desired state, then call the process, and no caller writes the pair by hand.

A stream-key change used to be the one place that stopped shared encodes without retiring them, writing the desired state by hand. It now stops nothing: the change, like a delete, is refused while any output of the pipeline is in use, shared encodes included (`isOutputInUse` in `outputDesiredState.ts`, the one rule for every such check), at the cost of a 15 s wait after Stop all for a shared encode to stop.

Considered: forgetting the per-output bookkeeping (run counters, last exit stderr, burst history) in `retire()` too. It would save a few bytes per output id ever created, and it would reuse run ids such as `out#1`, which breaks the one-grep-per-run guarantee in the diagnostics. So the maps are kept on purpose.

One known edge: output ids are `<pipeline>-<seq>` with `seq` the highest existing plus one, so deleting a pipeline's newest output lets the next one reuse its id and inherit that id's leftover entries in those maps. The only effect is cosmetic: its first exit may log "same stderr as previous" and its first warning burst may skip one History write. Not worth a unique id scheme.
