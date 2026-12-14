# Each pipeline owns its stream key; there is no key pool

Status: accepted, 2026-12-13 (implemented by [#41](https://github.com/live-miracles/bunryu/issues/41))

A pipeline's stream key is made when the pipeline is created, stored on the pipeline, and gone when the pipeline is deleted. It is only the secret, 32 random hex characters, with no label: the dashboard masks it whole, and the rejected-publishers list shows its first 4 characters. The key is regenerated per pipeline. That is refused while any of the pipeline's outputs is running, and it disconnects whoever still publishes on the old key; deleting a pipeline disconnects its publisher the same way. There is no global regenerate and no `stream_key_count`, so nothing caps the number of pipelines; the capacity figures in the introduction are guidance, as before.

This replaces a fixed pool of keys that pipelines borrowed and could share. Sharing caused edge cases in the publish hook, the restream-loop check, pipeline health, the dashboard and configuration paste, and the backup input needs one pipeline per key. The pool also meant a leaked key could not be retired: moving or deleting its pipeline left the publisher connected and later handed the key to the next new pipeline, and the only rotation, "Regenerate all", was allowed only with no pipelines at all.

Considered and rejected: keeping the pool but making keys unique per pipeline, with a separate key id so all values could be regenerated without deleting pipelines. It keeps a pipeline's key the same when the pipeline is deleted and recreated, which saves re-keying encoders, but it keeps a second entity, a cap to configure, a picker in the pipeline form, and the leaked-key reuse.

Consequences: deleting and recreating a pipeline, or pasting a configuration onto a fresh server, gives new keys that every encoder must be given. Introducing this wipes the database (see [ADR 0003](0003-no-migrations-and-no-legacy-tolerance.md)), so production encoders are re-keyed once, between events.
