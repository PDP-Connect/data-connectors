# Verification cases

Keep each substantial investigation in one dated case directory:
`YYYY-MM-DD-short-subject/`. The date is the case's recording date; Git history
owns later edits. Keep editable models, rendered views, inspected-source hashes
and the commands/results needed to reproduce the investigation together. Link
the case from the relevant agent/test guide and PR rather than leaving its only
copy in a chat or temporary visualization directory.

Use filenames that state the format, such as `replay.xgraph.json`. A statechart
is a behavior diagram; a TLA+ specification and its checker configuration are
formal-verification inputs. Include formal inputs and checker results only when
produced. A Stately URL renders its embedded model snapshot; it is a view, not
the source owner and not a test or formal-check run.

Keep original account recordings, HAR files, storage state and credentials
outside Git. Commit only the permitted sanitized claim from account recording;
case files must contain explanatory models and scrubbed or synthetic evidence.

| Case | What it records | Proof boundary |
| --- | --- | --- |
| [2026-12-03 — WHOOP replay](2026-12-03-whoop-replay/README.md) | Open-cycle repair and reproduced browser replay failures | Explanatory statecharts, regressions, live import/refresh and diagnostic replay; full conformance still has required coverage UNKNOWN |
