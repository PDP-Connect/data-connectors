# Prediction (written before the measured runs)

Written 2026-12-12 06:05 UTC, before any measured run. Disclosed: before writing this, the capture shim was smoke-run
once on three connectors to check that it starts a connector and stops after `DONE`. Only message types and counts
were looked at, not a suite result.

Counts are the suite's plan for each role with its artefact supplied (`buildAssessmentPlan`, suite 674ebef1a2 +
3493125f4b); "required" is MUST and MUST NOT records.

## source-declaration (21 required: 18 cases, 3 statement slots), per published declaration

| Records | Prediction | Why |
| --- | --- | --- |
| 4.6-3, 4.6-4, 5.3-3, 5.R798-1, 5.R798-3, 5.R798-4, 5.4-4-sd, 5.5-1, 5.5-3, 5.R875-1 | pass on every declaration | The publisher validates each declaration with the PDPP reference contract's own schema and semantic validator before publishing (`DCX/packages/connector-installer-core/source-declaration.mjs`); these checks read only the declaration. |
| 5.3-2, 5.5-2, 5.5-6 | pass, or not applicable where a declaration has no language map | Most declarations carry plain strings, not language maps. |
| 5.3-5, 6.17-1, 5.6-4 | pass or not applicable | Depends on consent-time fields and selection presets each declaration has. |
| 5.R936-1 | not run | Needs the authorization server's accepted resource identifier, which only a deployment shows. |
| S12-predicate-based-grant-scoping-4-m | not run | Needs declarations read from contrasting request contexts; a published file has one. |
| 5.3-10, 5.R868-1, S12-predicate-based-grant-scoping-4 | missing | Statement slots; the drafts are unsigned and are never fed. |

Admissions for `source-declaration`: Registered is not eligible. Predicted blockers: the 3 statement slots and the 2
not-run cases (item 6a), and the intake facts 7, 8, 8a, which only maintainers can confirm. Verified: also item 9 (the
publisher is not the data holder).

Source runner (`conformance:source`, declaration by URL + sha256): `not-tested`, exit 2. The declaration checks pass;
records are not tested because data-connectors serves no query base (that is DataConnect's resource server).

Risk: any declaration the reference-contract validator accepts but a newer suite check refuses would fail here. I
expect zero, with low confidence, because the publisher pins an older reference-contract commit.

## collection-runtime (6 required: 5 cases, 1 statement slot)

Measured on three file-input connectors (`ical` with a synthetic `.ics`, `twitter-archive` and `claude-code` with
their committed synthetic fixtures).

| Record | Prediction | Why |
| --- | --- | --- |
| 4.6-2 (key components are strings) | pass | The runtime builds `key` from declared string primary keys. |
| 4.6-9a (data key fields equal `key`) | pass | Same identity function feeds both. |
| 4.6-1a (delete carries its primary key) | not run | No file-input connector emits a tombstone, so the output has no delete. |
| 4.6-5a (non-empty key, not normalized) | not run | Every key in these connectors is a hash or an ASCII id; the check needs a compound or non-ASCII key. |
| 4.2-2a | not run | Decided by a resources-family case on an ingest interface: DataConnect's, not supplied here. |
| S10-credential-handling-1 | missing | Statement slot, draft unsigned. |

No admissions role exists for `collection-runtime` in the suite (`src/report/admissions.ts:21`), so the count comes
from the assessment records only.

## declaration-publisher (1 required)

5.5-4: missing (statement slot). Predicted not even in the assessment: supplying a declaration puts only
`source-declaration` in scope (`src/suite.ts:386`).

## profile-publisher (34 required: 15 cases, 15 statement slots, 4 suite gaps)

All missing: not run. The Collection Profile defines none of the things the suite's checks read (evidence procedure,
processing permission, companion binding), so there is no artefact to supply, and the suite has no "this profile
defines no such feature" answer. 8.17-23 has a statement draft.

## Total predicted

| Role | Required | Satisfied | Missing |
| --- | --- | --- | --- |
| source-declaration (per declaration) | 21 | 16 | 5 (3 statements, 2 inputs) |
| collection-runtime | 6 | 2 | 4 |
| declaration-publisher | 1 | 0 | 1 |
| profile-publisher | 34 | 0 | 34 |
