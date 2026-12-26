# Issue tracker

Issues and specs are GitHub Issues of `live-miracles/bunryu`, handled with the `gh` CLI. The
repository is public: redact as `AGENTS.md` says. External PRs are **not** a request surface for
triage.

Triage labels use their default names: `needs-triage`, `needs-info`, `ready-for-agent`,
`ready-for-human`, `wontfix`.

What is easy to get wrong:

- **Sub-issue**: `gh issue create --parent <parent>`, or `gh issue edit <parent> --add-sub-issue <child>`.
- **Blocking** uses GitHub's native dependencies: `gh issue create --blocked-by <n>,<n>`, or
  `gh issue edit <child> --add-blocked-by <blocker>`.
- **Open blockers**: `gh api repos/{owner}/{repo}/issues/<n> --jq .issue_dependencies_summary.blocked_by`
  (0 means startable). `gh issue view --json blockedBy` lists closed blockers too.
- **Close with an explanation**: `gh issue comment` first, then `gh issue close`. On an issue that is
  already closed, `gh issue close --comment` drops the comment and still exits 0.

## Wayfinding

For `/wayfinder`. The map is one issue labelled `wayfinder:map` that holds the Notes, Decisions-so-far
and Fog. Its tickets are sub-issues labelled `wayfinder:<type>` (`research`, `prototype`, `grilling`,
`task`).

- **Frontier**: the first open ticket in map order with no assignee and no open blocker:
  `gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: comment the answer, close the ticket, then add its gist and link to the map's
  Decisions-so-far.
