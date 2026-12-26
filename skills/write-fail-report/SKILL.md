---
name: write-fail-report
description: Write or update an incident write-up in fail-reports/, redacted for the public repo. Use for a fail report, incident report or post-mortem, and use its redaction checklist before committing any log excerpt.
---

# Write a fail report

`fail-reports/YYYY-MM-DD-short-kebab-title.md`, dated by the incident. Match the structure and tone of the
newest report, and keep it as short as the incident allows:

- Header: **Date** (say which time zone the times are in, normally IST), **Component**, **Trigger**,
  **Impact** (who and what, for how long, and what was not affected).
- Sections: Summary, Timeline, Evidence, Root cause chain, Findings and follow-ups (each done or open),
  Status.

Rules for the content:

- Keep facts (seen in logs, database or code), inferences and unknowns apart; say what you could not
  verify, such as the effect viewers saw.
- Name the source of each excerpt (unit, file, query) so it can be re-run, and the deployed version it
  came from.
- Link the fix by commit or file. Update `docs/` when the incident changes documented behaviour, usually
  `docs/3-operations/4-reliability.md` or `5-known-issues.md`.

## Redaction (required: the repo is public)

| Found in logs                                                           | Write                                         |
| ----------------------------------------------------------------------- | --------------------------------------------- |
| Stream key (32 hex), also as `back_…`, `swch_…` or `main_…`             | `<key>`, `back_<key>`, `swch_<key>`           |
| SRT passphrase                                                          | `<redacted-srt-passphrase>`                   |
| Destination URL with a key (`rtmp://a.rtmp.youtube.com/live2/<key>`)    | bare hostname only, e.g. `a.rtmp.youtube.com` |
| Encoder, customer or viewer IP, `ip:port`                               | `<redacted-ip>`                               |
| Cookies, tokens, `Authorization`, dashboard password, cloudflared token | omit                                          |

Before staging, scan the file. Every hit must be a deliberate placeholder (destination hostnames and
`10.x` VM addresses are fine), and pasted excerpts need a line-by-line reread:

```bash
f=fail-reports/<file>.md
grep -nE 'rtmps?://|srt://|passphrase|streamid|stream_key|key[0-9]+_|[0-9a-f]{32}|token|password|Authorization' "$f"
grep -nE '([0-9]{1,3}\.){3}[0-9]{1,3}|[0-9a-f]{0,4}(:[0-9a-f]{0,4}){3,}' "$f"   # IPv4 / IPv6
```

Show the user the report before committing.
