# Connector verification

Follow [AUTHORING.md](../AUTHORING.md) to build or change a connector and
[TESTING.md](../TESTING.md) for the commands and CI lanes. This document explains
what their evidence establishes and where to keep a reusable investigation.

## What the evidence establishes

| Evidence | What it establishes | Boundary |
| --- | --- | --- |
| Connector fixtures and regressions | Collection behavior for the supplied inputs and sequences | A fixture is not a live-account observation |
| PageShim tests | Browser behavior under the shim with fixture responses | A separate host or live provider needs its own observation |
| Account recording and replay | Output and checkpoints match the recorded oracle | Inspect source/declaration binding and the claim's limitations; a diagnostic pass is not exact replay or a completeness guarantee |
| Full conformance report | Verdicts for required checks against the reported source and configuration | Required UNKNOWN/WEAK/FAIL results remain non-passing; use the documented maintenance review for inherited gaps |
| Statechart or formal model | A diagram explains behavior; a checked model establishes its reported rules within its assumptions and bounds | Opening Stately does not run application tests or a formal checker |

CI runs the repository's fixture, compatibility and tooling checks. Its evidence
summary recomputes claim binding but does not replay private account recordings;
its static conformance summary is informational. Green CI is not a live-provider
observation or a full-conformance verdict. The [investigation guide](system-investigation.md)
owns diagnosis and the formal checker policy.

## Keep an investigation with its connector

Keep a substantial connector investigation at
`connectors/<key>/evidence/YYYY-MM-DD-short-subject/`, beside the latest
machine-readable `evidence/claim.json`. The date identifies the investigation;
Git records subsequent edits. A separate investigation gets a new dated case.
The existing source-digest exclusion for `evidence/` lets explanatory artifacts
change without making an unchanged collector's claim stale.

Keep editable models, rendered views, inspected-source hashes and reproduction
commands/results together. Use names that identify the format, such as
`replay.xgraph.json`. Preserve actual formal specifications, rules/configuration
and checker metadata when produced. Link the case from its relevant agent/test
guide and PR. Keep a shared-runtime regression in its owning package even when
a connector case records the investigation that exposed it.

Raw account recordings, HAR files, storage state and credentials stay outside
Git. From an account recording, commit only the permitted sanitized claim;
case artifacts contain explanations and scrubbed or synthetic evidence.

## Maintain the evidence when behavior changes

Rerun the affected regression and an ordinary/no-fault control. For shared HAR
replay changes, run its real-browser and strict-verifier regressions and assess
the repository CI shards. Other providers' live compatibility requires separate
authorized account evidence.

Update a model when its described behavior or evidence changes, keeping its
render, Stately URL and source snapshot consistent. A Stately link embeds a
model snapshot and needs no periodic account save. Collection source or manifest
changes require a fresh capture before renewing a bound claim; a replay-driver
repair can retry the unchanged recording. Preserve the failing recording while
diagnosing it, within the account owner's retention authorization.

The [WHOOP replay case](../connectors/whoop/evidence/2026-12-03-replay/README.md)
contains the editable diagrams, reproduced failures, test/replay commands and
dated observations for the investigation that established this arrangement.
