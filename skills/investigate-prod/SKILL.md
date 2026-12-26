---
name: investigate-prod
description: Inspect the production Bunryu VM read-only - journald, structured diagnostics, deployed version, service state. Use when the user asks what happened on the server, why an output or input misbehaved, or to check logs there. NOT for deploying, restarting or changing config.
---

# Investigate production (read-only)

## Rules

- **Look, don't touch**; a stream may be live. No service restarts, installs, `kill`, database writes
  or edits. Deploying or restarting is a separate, explicit request, and never during a live event
  unless the user says so.
- **Secrets stay on the VM.** Don't `cat` the database, `srs.conf`, `goryu.json` or env files; query
  only what the question needs. Redact in chat and reports as in the
  [write-fail-report](../write-fail-report/SKILL.md) skill. A file you must copy goes in the scratchpad.
- Filter on the VM (`grep`, `tail`, `cut -c1-600`) instead of pulling whole files.

## Access

```bash
gcloud compute ssh bunryu --zone=asia-south1-b --tunnel-through-iap --command '<read-only command>'
```

On "Reauthentication failed" ask the user to run `! gcloud auth login` (it needs a browser).

## Layout

- Services: `srs.service`, `goryu.service`, `bunryu.service`; all log only to journald.
- App in `/opt/bunryu`, config in `/etc/bunryu/`, database `/var/lib/bunryu/db.sqlite`.
- Diagnostics: `/var/lib/bunryu/diagnostics/diagnostics-YYYY-MM-DD.jsonl` (`.N` suffix past 100 MB; kept
  30 days, 5 GB in total).
- **Times**: `ts` inside the diagnostics is UTC. File names, journald and the fail reports use the
  host's local time (IST, UTC+05:30).

## Recipes

```bash
sudo -u bunryu git -C /opt/bunryu log --oneline -3        # deployed version
sudo journalctl -u bunryu.service --since '-2 hours' --no-pager | tail -n 100
sudo journalctl -k --since '-1 day' --no-pager | grep -iE 'oom|killed process'
# The directory is not world-readable, so the glob must expand inside sudo:
sudo sh -c 'grep "\"event\":\"ffmpeg-exited\"" /var/lib/bunryu/diagnostics/diagnostics-$(date +%F).jsonl' | cut -c1-900 | tail
# Everything about one output, without the per-minute snapshots
sudo sh -c 'grep "\"outputId\":\"3-1\"" /var/lib/bunryu/diagnostics/diagnostics-2026-10-06.jsonl' | grep -v health-snapshot | cut -c1-600
# Event counts for a day, to spot floods
sudo sh -c 'grep -oh "\"event\":\"[a-z-]*\"" /var/lib/bunryu/diagnostics/diagnostics-2026-10-06.jsonl' | sort | uniq -c | sort -rn | head -n 30
```

## Events worth knowing

`grep -rhoE "(event|logEvent)\(\s*['\"][a-z-]+" src` lists most names. Not obvious from the name:

- `ffmpeg-exited` has the stderr tail; `ffmpeg-restart` is a watchdog's action, with `inputSource`
  (the stream's state on its server) for a socket or stall restart.
- `job-user-start` is a person pressing Start; `job-recovered` is a minute of running after a crash.
- `relay-*` events are about Goryu. `encodeId` names a shared encode, `renditionId` the one an output reads.
- `health-snapshot` is written once a minute: SRT counters, per-output RSS, CPU and bitrate, host load.

## Method

1. Pin the time window and the pipeline or output id.
2. Check the deployed version: the VM often lags `master`, so the behaviour may already be fixed.
3. Read the transitions around the window first (input, SRS, Goryu, output start, exit and restart),
   then the `health-snapshot`s on either side.
4. Separate what the logs show from what you infer, and say what you could not see.
