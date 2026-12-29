---
name: control-abl
description: Control an AJA BRIDGE LIVE (ABL) encoder through its REST API. Use to check its inputs and outputs, start, stop, create or change its pipelines, or send a test or bonded SRT stream from it.
---

# Control an AJA BRIDGE LIVE

[`abl.sh`](abl.sh) makes one API call: it logs in, checks the encoder's certificate, masks secrets and
fails on an error. The encoder documents its whole API at `$ABL_URL/api` (no login): search that page
for fields that aren't here.

A pipeline here is the encoder's own: one input with its outputs. It is not a Bunryu pipeline.

## Rules

- **The encoder may be live.** Reading is always fine. Start, stop, change or delete only a pipeline
  the user named for that action, or one you created. Tell the user which others are `ACTIVE` before
  you add load, and check that their state stays `OK`.
- **Some `GET`s are not reads**: `system/reboot`, `shutdown`, `restart-service` and `reinstall` act at
  once and take every pipeline down. `abl.sh` refuses them. When the user asks for one, confirm it, then
  set `ABL_ALLOW_POWER=yes` for that call.
- **Keep the encoder's address, stream IDs and passphrases out of the repository**, issues and PRs.

## Connect

Everything is in `~/.config/abl.env` (mode 600), which `abl.sh` reads itself. Never print that file.

- `ABL_URL=https://<address>`, `ABL_USER` and `ABL_PASSWORD`. For a missing address, ask the user. For a
  missing or refused (`401`) login, use the `request_secret` tool (`delivery: "file"`, two fields) where
  it exists and add the values without showing them:
  `printf 'ABL_PASSWORD=%q\n' "$(cat "$file")" >> ~/.config/abl.env`. Otherwise ask the user to edit the
  file. The login stays out of the chat.
- `ABL_PIN`, the certificate's key, is added by the first call. Exit code 90 later means another
  certificate answered: ask the user whether the encoder was replaced or reinstalled before you remove
  that line.

## Read

```bash
ABL=skills/control-abl/abl.sh
$ABL GET pipelines | jq -c '.[] | {id, name, runningState, inputs: [.inputs[].source.address.url],
  outputs: [.outputs[]?.sink.addresses[] | {url, bonded: .srt.redundancy}]}'
$ABL GET pipeline/<id>/state | jq '{status, operationState,
  input: [.inputs[] | {name, status, decodedFps, messages: [.messages[].message]}],
  outputs: [.outputs[] | {name, status, transcodedFps, droppedFps, messages: [.messages[].message]}]}'
$ABL GET system/network-interfaces   # the names used at the end of an address, such as eno1
$ABL GET system/sdi-devices
```

- `state` exists only while a pipeline runs; a stopped one answers `404`.
- "is not receiving any data from source" means no signal on that SDI port. The ports have no signal
  check of their own: only a running pipeline tells.

## Change

| Task        | Call                                                                     |
| ----------- | ------------------------------------------------------------------------ |
| Start, stop | `PUT pipeline/<id>/start`, `PUT pipeline/<id>/stop`                      |
| Change      | `PATCH pipeline/<id>` with a JSON Patch; `/outputs/id=0/…` selects by id |
| Create      | `POST pipeline` with the whole pipeline, without `id`; it starts at once |
| Delete      | `DELETE pipeline/<id>`; confirm with the user first, there is no undo    |

- Change with `PATCH`, never by sending back what you read: its secrets are masked, so a `PUT` would
  store `<hidden>` as the passphrase.
- A `PATCH` restarts a running pipeline, which interrupts all its outputs. A stopped one stays stopped.
- `503` on a start or stop means it is already in that state or still changing. Read `runningState`,
  wait 2 seconds and try again, up to 10 times.
- After a start, poll `state` until it is `OK`. `WARNING` is normal for the first seconds.

## Bonded SRT output

One output address with a second path. The encoder sends the whole stream on both (broadcast mode), and
after losing both it connects again by itself with a new group.

```json
{
  "url": "srt://<server>:10081:eno1",
  "srt": {
    "mode": "CALLER",
    "latency": 240,
    "overhead": 25,
    "encryption": "AES_128",
    "streamID": "<publish stream ID>",
    "passphrase": "<passphrase>",
    "redundancy": ["srt://<server>:10081:eno2"]
  }
}
```

## Test without an SDI signal

Create a pipeline of your own, named so that it is clearly a test, with a UDP input, and send it a test
picture from a machine on the same network. Ask the user before you delete it at the end; leave it stopped
if they want to keep it.

```json
{
  "id": 0,
  "source": {
    "streamType": "MPEG_TS",
    "complianceWith": "AUTO",
    "address": { "enabled": true, "url": "udp://0.0.0.0:7001:eno1" }
  },
  "videoConfigurationMode": "MANUAL_AFTER_DETECTION",
  "video": {
    "pid": 256,
    "format": "H264",
    "width": 1920,
    "height": 1080,
    "sampling": "4:2:0",
    "depth": 8,
    "scanRate": "50",
    "scan": "PROGRESSIVE"
  },
  "audioConfigurationMode": "MANUAL_AFTER_DETECTION",
  "audio": [
    {
      "id": 0,
      "pid": 257,
      "format": "AAC_ADTS",
      "rate": 48000,
      "channels": 2,
      "passthrough": false
    }
  ]
}
```

```bash
ffmpeg -v error -nostdin -re -f lavfi -i testsrc2=s=1920x1080:r=50 -f lavfi -i sine=440:r=48000 \
  -c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p -g 50 -b:v 12M -maxrate 12M -bufsize 6M \
  -c:a aac -b:a 192k -ac 2 -f mpegts -muxrate 14M -streamid 0:256 -streamid 1:257 \
  'udp://<encoder>:7001?pkt_size=1316&bitrate=14500000&burst_bits=80000'
```
