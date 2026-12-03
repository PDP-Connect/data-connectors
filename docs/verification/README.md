# Verification cases

For a connector investigation, keep the dated case beside its claim:
`connectors/<key>/evidence/YYYY-MM-DD-short-subject/`. Keep the latest
machine-readable claim at `evidence/claim.json`; the dated directory holds
editable models, rendered views, inspected-source hashes and reproduction
commands/results. The existing source-digest exclusion for `evidence/` lets
explanations change without making an unchanged collector's claim stale.

For a shared-runtime investigation without a particular connector, use
`docs/verification/YYYY-MM-DD-short-subject/`. The date is the case's recording
date; Git owns later edits. Link a case from the relevant agent/test guide and
PR. Use a new case for a separate investigation, not for every diagram edit.

Use filenames that state the format, such as `replay.xgraph.json`. A statechart
is a behavior diagram; a TLA+ specification and its checker configuration are
formal-verification inputs. Include formal inputs and checker results only when
produced. A Stately URL renders its embedded model snapshot; it is a view, not
the source owner and not a test or formal-check run. The [investigation guide](../system-investigation.md#formal-model-checks)
owns this repository's formal checker policy.

Keep original account recordings, HAR files, storage state and credentials
outside Git. Commit only the permitted sanitized claim from account recording;
case files contain explanatory models and scrubbed or synthetic evidence.

| Case | What it records | Proof boundary |
| --- | --- | --- |
| [2026-12-03 — WHOOP replay](../../connectors/whoop/evidence/2026-12-03-replay/README.md) | Open-cycle repair and reproduced browser replay failures | Explanatory statecharts, regressions, live import/refresh and diagnostic replay; full conformance still has required coverage UNKNOWN |

## How this fits other connectors

Use the existing [authoring procedure](../../AUTHORING.md) and [test lanes](../../TESTING.md).
They answer different questions: connector fixtures exercise collection rules;
PageShim exercises browser compatibility; account recording/replay compares
captured output and checkpoints; full conformance also checks stream coverage.
CI's evidence summary recomputes source/declaration binding, but does not rerun
private account recordings. Its static conformance summary is informational;
green CI is not a full-conformance verdict.

A dated case preserves a useful investigation; it adds no mandatory statechart
or formal model to every connector. Change the shared procedure when the method
changes. Keep a reproduced failure in the existing owner test. When shared HAR
replay changes, run its real-browser and strict-verifier regressions, including
ordinary-response/no-assistance controls, then assess the repository CI shards.
Other providers' live behavior requires separate authorized account evidence.

At PR head `2558e7d` on 2026-12-03, the existing evidence evaluator found 69
connector manifests (38 require a browser): 64 had no committed replay claim,
three had bound diagnostic claims (Claude Code, Codex, WHOOP), and two had stale
diagnostic claims (Readwise, Strava). This inventory says what is committed and
bound at that revision, not which connectors work or how a teammate tested them.
Recheck current claims with the existing summary command, for example:

```sh
node --import tsx packages/polyfill-connectors/scripts/connector-evidence-summary.ts whoop readwise strava
```
