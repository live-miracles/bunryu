# Domain docs

- [`GLOSSARY.md`](../../GLOSSARY.md) is the project's one vocabulary. Use its terms in issues, tests,
  code and proposals, not the ones it lists under `_Avoid_`. Add a term there when one is resolved,
  in the same format.
- [`docs/adr/`](../adr) has short records of a rule or boundary that is hard to reverse and
  surprising without context, including refactors that were considered and rejected.
- [Design decisions](../4-reference/3-design-decisions.md) has the longer ones that are mostly
  evidence: why SRS, FFmpeg and Goryu are used as they are, measurements, when to revisit.

Read the records that touch the area you work in. Say each thing in one of the two and link from the
other. When a proposal contradicts one, say which and why it is worth reopening.

A new page anywhere in `docs/` needs its line in [`docs/README.md`](../README.md).
