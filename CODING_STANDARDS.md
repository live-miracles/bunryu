# Coding standards

The judgement calls a reviewer checks a change against. Mechanical rules are checks instead:
oxlint and ShellCheck (`npm run lint`), `tsc` with `strict` (`npm run typecheck`), Biome
(format, import order and its recommended lint rules) and shfmt (`npm run format:check`),
and the docs link checker. Where a rule below has a check, it says so. Fix the code to pass
a check; loosen a rule only in its own commit, with the reason in the tool's
[design decision](docs/4-reference/3-design-decisions.md).

[`AGENTS.md`](AGENTS.md) has the product priorities these rules serve (reliability first) and
the steps of a change (docs, checks, redaction).

## Output management stays plain

The Job module (`src/services/jobs.ts`), its owners (`outputs.ts`) and the paths that start, stop, restart and retire an output pick the
implementation with fewer states, fewer moving parts and fewer places to break over a faster or
cleverer one ([ADR 0001](docs/adr/0001-robustness-before-performance-in-output-management.md)).
A change there is a small step, with a test of the ordering it relies on. Send back one that
could leave an output with two FFmpeg processes, wanted running but never started or retried,
or shown in a state its process is not in. The dashboard is less critical: ordinary refactoring
judgement applies there.

## Failures leave evidence

- A process start, exit or restart, an input or output transition, an SRS or relay transition
  and a watchdog action each write a structured, timestamped diagnostic with its context: the
  pipeline and output ids, exit status, reason, the threshold that fired, the FFmpeg stderr
  tail. Logs are private and not redacted.
- A warning that can repeat per packet or per frame is bounded: the first of its kind, periodic
  summaries and a recovery line (`utils/logThrottle.ts`, the timestamp-warning episodes in
  `jobs.ts`). Every suppressed line is counted, so totals stay exact.
- A tolerated error is logged with the degraded state it leaves; a bare `catch {}` needs a
  comment saying why nothing is lost.
- Known benign noise (an upstream disconnect) is classified, not reported as an incident.
- A watchdog, retry or restart loop is bounded and logs each action. A threshold or alert
  needs a recorded reason (the incident or measurement behind it) in the reliability page or
  [design decisions](docs/4-reference/3-design-decisions.md).

## Types

### A closed set is a union, and a table over it is a `Record`

Events, codes and modes the code compares against are a string literal union in
`src/types.ts`, not literals repeated across files. A lookup keyed by one is a
`Record<TheUnion, Value>`, so a new member does not type-check until each table says what it
means for it (`PipelineLogEvent` and its severities in `utils/activityFeed.ts`). A value read
back from the database or an older version is still `string`, narrowed with `Object.hasOwn`.

A `switch` on a union names every member as its own `case`, without a `default` that quietly
absorbs the member added next month. Enforced by oxlint
(`switch-exhaustiveness-check`).

### Every `any` and every assertion is a leak

`any`, `as T` and `x!` switch the checker off where you are least sure. Write the type you
mean: a named `interface` for a known shape; `unknown`, then narrowed, for input; a constrained
generic for a value that varies by caller. `as const` and `satisfies` are fine. Narrow
untrusted input (a request body, SRS or relay JSON, `bunryu.json`) once, at the edge, so the
code behind it holds a real type. A non-null assertion on a DOM lookup the page always has is
tolerated in `public/ts/features/`; a changed line elsewhere should not add one.

### Optional parameters are suspect

An optional parameter is a bug by omission waiting for a caller. Make it required unless
leaving it out is genuinely correct for most callers, and prefer correctness over keeping an
old call shape working (the repo keeps no back-compat layers).

### Promises are awaited, handled or marked `void`

An async callback that rejects with no handler crashes the control plane. Await a promise,
`.catch` it where it is made, or write `void promise` when fire-and-forget is the intent; never
hand an async function to a slot that expects a `void` callback. Throw `Error`s, not values.
Enforced by oxlint (`no-floating-promises`, `no-misused-promises`, `await-thenable`,
`only-throw-error`).

## Design

- **Plain over clever.** Simple code and clear behaviour over abstractions, compatibility
  layers and speculative flexibility. A schema change wipes the database and bumps
  `SCHEMA_VERSION`; it adds no migration.
- **Derive, don't store.** A value worked out from one already held is computed, not kept in a
  second field that must agree with the first.
- **Rules are pure, effects stay at the edge.** A decision (a verdict, an alert, a Problem, a
  form's payload) is a pure function of its inputs; the service or the `features/` file around
  it reads, writes and draws. The dashboard holds no status rules: it shows the server's verdict.
- **Inject what a test must control.** The clock, timers, `fetch`, the SRS API (`SrsApi`), host
  readings and process spawning are passed in, so a test sets them instead of patching globals.
- **Deep modules.** A small interface over a deep implementation; a module that only passes
  calls through is a candidate to fold into its caller.
- **One name for one thing**, from [GLOSSARY.md](GLOSSARY.md), the same in code, UI and docs.

## Tests

- A test checks behaviour through a module's public interface and must be able to fail for a
  real bug a caller would see. Mock at the boundaries only (FFmpeg, SRS, the relay, the clock,
  the network); use the real module behind them.
- A bug fix comes with a regression test seen failing for the intended reason first.
- When behaviour changes or something is removed, the existing tests are updated. A test whose
  only job is to prove something is gone is deleted, not added. A new `test(...)` guards a
  rule, a failure case or an ordering the code relies on; a one-line check folds into an
  existing test.
- Test names describe behaviour ("an event an older version wrote is plain information").
- Fakes are typed against the real interface (`tsconfig.test.json`), so a drifting fake fails
  typecheck.

## Docs

- A change that alters behaviour, capacity, protocols or guarantees updates every page that
  describes it in the same change, and removes or corrects the text it makes wrong rather than
  appending. A stale statement is worse than a missing one.
- To find those pages, search `docs/` and `README.md` for the feature's name, and check:
  - **`docs/2-usage/`** for what users see and do: publishing, outputs, preview.
  - **`docs/3-operations/`**:
    - security, configuration (`bunryu.json` keys), reliability (watchdogs and
      recovery);
    - the [security review](docs/3-operations/6-security-review.md), the document
      handed to security reviewers: when a change adds, weakens or removes a control, or
      accepts a new risk (a default, an open port, a trust assumption), update its tables
      and its "Points a review may raise" section;
    - known issues: add workarounds, and remove entries that no longer apply.
  - **`docs/4-reference/1-api.md`** for any added or changed route, request body or
    response.
  - **`docs/4-reference/3-design-decisions.md`** when you choose or reject an
    approach, a component or an upstream feature. Record the decision, the reasons,
    the evidence (measurements, test results), and when to revisit it.
  - **`docs/1-getting-started/`**:
    - the introduction for capacity limits or the architecture diagram, and
      `4-sizing.md` for measured CPU/RAM costs and example machine sizes;
    - install and Docker for install steps or pinned components.
  - **`README.md`** only when the pitch, feature list or install steps change.
  - **[`docs/agents/code-map.md`](docs/agents/code-map.md)** when you add a module or an entry goes stale.
- User pages say what a feature is and how to use it. Developer pages record why: the incident,
  measurement or test behind a choice, in design decisions, reliability or sizing.
- Each thing is said once, in the page it belongs to, and linked from elsewhere. No changelog
  narration, speculative options or text that restates the code.
- The [security review](docs/3-operations/6-security-review.md) stays professional: reasons
  and mitigations, no change history.

## Public repository

No real stream key, SRT passphrase, destination URL or customer IP in code, config, tests,
docs or fail reports. Redact to `<key>` (`main_<key>`, `back_<key>`), `<redacted-ip>`,
`<redacted-srt-passphrase>`, keeping the non-secret parts (a `main_` or `back_` prefix, a bare hostname).
