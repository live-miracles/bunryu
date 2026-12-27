# Each pipeline owns its stream key; there is no key pool

Status: accepted, 2026-12-13 (implemented by [#41](https://github.com/live-miracles/bunryu/issues/41)); amended 2026-12-27: a key can no longer be regenerated, and deleting a pipeline disconnects nobody

A pipeline's stream key is made when the pipeline is created, stored on the pipeline, and gone when the pipeline is deleted. It is only the secret, 32 random hex characters, with no label: the dashboard masks it whole, and the rejected-publishers list shows its first 4 characters. The key never changes: it is retired by deleting the pipeline, which is refused while any of its outputs is in use. An encoder still publishing on it stays connected, unread, and its next connection is refused. There is no `stream_key_count`, so nothing caps the number of pipelines; the capacity figures in the introduction are guidance, as before.

This replaces a fixed pool of keys that pipelines borrowed and could share. Sharing caused edge cases in the publish hook, the restream-loop check, pipeline health, the dashboard and configuration paste, and the backup input needs one pipeline per key. The pool also meant a leaked key could not be retired: moving or deleting its pipeline left the publisher connected and later handed the key to the next new pipeline, and the only rotation, "Regenerate all", was allowed only with no pipelines at all.

Until 2026-12-27 a key could also be regenerated in place. That was removed: creating a new pipeline, copying the outputs to it and deleting the old one does the same, and the encoder can be moved while the old pipeline is still live. It was rarely needed, and every part that follows an input between polls had to handle a key that changed under it. The cost is that the replacement has a new pipeline number and an empty History, and that the old key works until the old pipeline is deleted.

Considered and rejected: keeping the pool but making keys unique per pipeline, with a separate key id so all values could be regenerated without deleting pipelines. It keeps a pipeline's key the same when the pipeline is deleted and recreated, which saves re-keying encoders, but it keeps a second entity, a cap to configure, a picker in the pipeline form, and the leaked-key reuse.

Consequences: deleting and recreating a pipeline, or pasting a configuration onto a fresh server, gives new keys that every encoder must be given. Introducing this wipes the database (see [ADR 0003](0003-no-migrations-and-no-legacy-tolerance.md)), so production encoders are re-keyed once, between events.
