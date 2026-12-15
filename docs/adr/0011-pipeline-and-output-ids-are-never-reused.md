# Pipeline and output ids are never reused

Status: accepted, 2026-12-15

A pipeline took the lowest free id and an output was `<pipeline>-<seq>` with `seq` the highest existing plus one, so a deleted pipeline's or output's id went to the next one created. Everything keyed by id then had to be cleared on delete or the newcomer inherited it (stored History, the Job module's maps, auto-switch and alert state, the saved list order); a request from a tab still showing the deleted pipeline acted on the new one instead of failing; and "pipeline 3" in yesterday's journald or diagnostics could be a different pipeline from today's. So both ids are now plain integers from SQLite `AUTOINCREMENT`, never handed out twice, and an output's id is its own number, unique on the server, with its pipeline in the `pipeline_id` column only.

Considered: UUIDs or prefixed random ids. They are as unique, but operators read these ids in logs, Job ids and API calls, and nothing needs them unique across servers (a pasted configuration matches pipelines by name). Filling gaps was the old choice, to keep ids and the stream-key prefixes they were part of small; keys no longer contain the id.

Consequences: ids climb with churn, and so does the default name `Pipeline <id>` the API gives a pipeline created without one (the dashboard's form requires a name). An output's log tag prints `<pipeline>-<output>` (`3-213`) so a grep still shows the pipeline; its id everywhere else is the bare number. Forgetting per-id state on delete only frees memory now, it no longer guards correctness.
