# Coding standards

The judgement calls a reviewer checks a change against. What a tool checks (`npm run lint`,
`npm run typecheck`, `npm run format:check`) is not repeated here. Fix the code to pass a check;
loosen a rule only in its own commit, with the reason in the tool's
[design decision](docs/4-reference/3-design-decisions.md). [`AGENTS.md`](AGENTS.md) has the
priorities these rules serve.

## Output management stays plain

This covers the Job module (`src/services/jobs.ts`), its owners, and every path that starts, stops,
restarts or retires an output. Robustness comes first, performance second: take the implementation
with fewer states and moving parts over a faster or cleverer one, unless a very good reason is
written down ([ADR 0001](docs/adr/0001-robustness-before-performance-in-output-management.md)).
A change there is a small step, with a test of the ordering it relies on. Send back one that could
reach an invalid state:

- two FFmpeg processes for one output;
- an output that should run but was never started, or is not being retried;
- an output shown as stopped while its process runs, or as running when it does not.

The dashboard is less critical; ordinary refactoring judgement applies there.

## Failures leave evidence

- A process start, exit or restart, an input, output, SRS or Goryu transition and a watchdog action
  each write a structured diagnostics event with its context: pipeline and output ids, exit status,
  reason, the threshold that fired, the stderr tail. Logs are private and not redacted.
- A warning that can repeat per packet or frame is bounded (`utils/logThrottle.ts`): the first one,
  periodic summaries, a recovery line. Suppressed lines are counted, so totals stay exact.
- A tolerated error is logged with the degraded state it leaves; a bare `catch {}` needs a comment
  saying why nothing is lost. Known benign noise is classified, not reported as an incident.
- A threshold or alert needs a recorded reason (an incident or measurement) in the reliability page
  or design decisions.
- Diagnostics keep to their retention and size caps.

## Types

- A closed set the code compares against is a string literal union in `src/types.ts`, and a lookup
  over it is a `Record<TheUnion, Value>`, so a new member fails typecheck until each table covers
  it. A value from the database or an older version is still `string`; narrow it with `Object.hasOwn`.
- No new `any`, `as T` or `x!`. Narrow untrusted input (request bodies, SRS or Goryu JSON,
  `bunryu.json`) once, at the edge. `x!` is tolerated only for a DOM lookup the page always has, in
  `public/ts/features/`.
- A parameter is required unless leaving it out is correct for most callers. Change the callers
  rather than keep an old call shape working.

## Design

- **Derive, don't store** a value that can be computed from one already held.
- **Rules are pure, effects stay at the edge.** A verdict, alert, Problem or form payload is a pure
  function; the service or `features/` file around it reads, writes and draws. The dashboard holds
  no status rules: it shows the server's verdict.
- **Inject what a test must control**: the clock, timers, `fetch`, `SrsApi`, host readings, process
  spawning.

## Schema changes wipe the database

There are no migrations and no tolerance for old formats, in the database or in code
([ADR 0003](docs/adr/0003-no-migrations-and-no-legacy-tolerance.md)). A changed table, column or
persisted format bumps `SCHEMA_VERSION` in `src/db/schema.ts`, and the old database is refused at
startup.

## Tests

- Test behaviour through a module's public interface. Mock only the boundaries (FFmpeg, SRS, Goryu,
  the clock, the network), with fakes typed against the real interface.
- A bug fix comes with a regression test seen failing for the intended reason first.
- When behaviour changes or goes away, update the existing tests; add none that only proves
  something is gone. A new `test(...)` guards a rule, a failure case or an ordering; a one-line
  check folds into an existing test.

## Docs

A change updates every page that describes what it alters, and corrects or removes the text it
makes wrong. Search `docs/`, `skills/` and `README.md` for the feature's name, and check:

- `docs/1-getting-started/`: capacity, sizing, install steps, pinned components.
- `docs/2-usage/`: what users see and do.
- `docs/3-operations/`: configuration keys, reliability (watchdogs, recovery), known issues.
- The [security review](docs/3-operations/6-security-review.md), which is handed to security
  reviewers: update it when a change adds, weakens or removes a control or accepts a new risk. It
  gives reasons and mitigations, no change history.
- `docs/4-reference/1-api.md`: routes, request bodies, responses.
- `docs/4-reference/3-design-decisions.md`: an approach, component or upstream feature chosen or
  rejected, with the reasons, the evidence and when to revisit.
- `docs/agents/code-map.md`: a new module, or an entry that went stale.
- `skills/`: the commands, routes and request fields a skill tells an agent to use.
- `README.md`: only when the pitch, feature list or install steps change.

User pages say what a feature is and how to use it; developer pages record why. Say each thing once
and link to it. No changelog narration and no text that restates the code.
