---
name: control-bunryu
description: Control a running Bunryu instance (local, test stack or production) through its REST API. Use to check, create, change, start or stop pipelines and outputs on it. For server logs use investigate-prod; to start a test stack use run-bunryu.
---

# Control a Bunryu instance

Everything the dashboard does goes through the [REST API](../../docs/4-reference/1-api.md), with one
password and a session cookie. (That page is large: search it, don't read it whole.)

## Rules

- **Production may be live.** `GET` is always fine. Whatever interrupts a destination or encoder
  (stop, restart, delete, changing a destination or encoding, regenerating a key, switching inputs)
  is only for an action the user asked for on that instance, and never during a live event unless
  they said so.
- **Never print or store secrets**: the password, stream keys, SRT passphrase, publish URLs and
  destination URLs. Filter `/api/config` with `jq` as below.
- **Log in once** and reuse the cookie (valid 7 days). 5 wrong passwords in a minute lock the IP out
  for 5 minutes, so never retry a failed login in a loop.

## Connect

`BUNRYU_URL` is `http://localhost:8080` for `npm run dev`, `http://localhost:18080` for the
[test stack](../run-bunryu/SKILL.md) (password `admin` for both unless set otherwise), or the public
dashboard address for production. Have the user put that password in `$BUNRYU_PASSWORD`.

```bash
JAR=$(mktemp)
api() {  # api METHOD PATH [JSON_BODY]; prints the { "error" } body and fails on 4xx/5xx
  local args=(-sS --fail-with-body -b "$JAR" -X "$1" "$BUNRYU_URL$2")
  [ -n "$3" ] && args+=(-H 'content-type: application/json' -d "$3")
  curl "${args[@]}"
}
jq -n --arg p "$BUNRYU_PASSWORD" '{password:$p}' |
  curl -sS -f -c "$JAR" -H 'content-type: application/json' -d @- "$BUNRYU_URL/api/auth/login"
# when done: api POST /api/auth/logout; rm -f "$JAR"
```

## Read state

```bash
api GET /api/config | jq '{pipelines: [.pipelines[] | {id, name, groupId, mainType, backup}],
  outputs: [.outputs[] | {id, pipelineId, name, desiredState, videoEncoding, audioEncoding}]}'
# refreshed every 5 s
api GET /api/health | jq '.pipelines | map_values({connected: .input.connected, mediaOk: .input.mediaOk,
  alerts: [.alerts[].code], outputs: (.outputs | map_values({status, warningReason, failures}))})'
```

- `desiredState` (config) is what the user wants, `status` (health) what is happening. `running` with
  a `warningReason` is delivering but unhealthy.
- `input.connected` counts only an encoder on the input's own type; one on the other protocol is in
  `input.ignoredPublisher`. `mediaOk` is the ffprobe result, `null` until probed.
- Why an output failed: `GET /api/pipelines/<id>/outputs/<outId>/errors`. Input events:
  `GET /api/pipelines/<id>/logs`.

## Change

Paths are under `/api/pipelines`.

| Task                     | Call                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Create a pipeline        | `POST ` with `{"name":"Main","mainType":"rtmp"}` (SRT without `mainType`)                                  |
| Rename, input settings   | `POST /<id>` with `name` (always required) and `mainType`, `backup`, `backupType`, `autoSwitch`, `groupId` |
| Switch inputs            | `POST /<id>/switch` with `{"to":"backup"}`                                                                 |
| New stream key           | `POST /<id>/regenerate-key` (disconnects the encoder)                                                      |
| Add outputs              | `POST /<id>/outputs` with one, or `/<id>/outputs/bulk` with `{"outputs":[…]}` (all or none)                |
| Edit an output           | `POST /<id>/outputs/<outId>` with the changed fields; a new destination or encoding restarts a running one |
| Start, stop, restart one | `POST /<id>/outputs/<outId>/start`, `/stop`, `/restart`                                                    |
| Start or stop all        | `POST /<id>/outputs/start-all`, `/stop-all`                                                                |
| Delete                   | `DELETE /<id>/outputs/<outId>`, `DELETE /<id>`                                                             |

An output is `{"name", "url", "videoEncoding", "audioEncoding"}`. `videoEncoding` is `copy` unless
asked otherwise. `audioEncoding` is `copy`, a track (`1`), one channel of a track (`0c1`) or, for SRT
destinations only, a list (`0,1`); all count from 0. For an RTMP destination fed by an SRT input, pick
a track instead of `copy`.

After a start, poll `/api/health` until the output is `running` or `failed`: a `200` only means it was
accepted, and `start-all` staggers the starts. An output started with no live input stays `stopped`
until an encoder connects; that is not an error.

A `409` means something is in use: input settings, regenerating a key, clearing outputs and deleting a
pipeline all need its outputs stopped, and a restart needs a running output and 5 s since the last one.
Shared encodes (`sharedEncodes` in the health) are managed by the server; leave them alone.
