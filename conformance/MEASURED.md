# Measured

## Result

`target.json` pins **60 connector entries with 57 unique declaration digests**. Three pairs share bytes: `anthropic` and `anthropic-live`, `oura` and `oura-browser`, and `strava` and `strava-browser`.

| Required declaration results | Connector entries | Unique digests |
| --- | ---: | ---: |
| 15 of 21 satisfied, 6 Not run, zero observed failures | 57 | 54 |
| 14 of 21 satisfied, 6 Not run, 1 Fail | 2 | 2 |
| 13 of 21 satisfied, 6 Not run, 2 Fail | 1 | 1 |
| **Total** | **60** | **57** |

The table joins verdicts and reasons in `expected-results.json` to digests in `target.json`. Satisfied means Pass or Not applicable because a Core condition did not hold. Each declaration has six required rows with verdict Not run. The three failing entries are `meta`, `spotify` and `steam`.

The registry inputs in `target.json` under `unavailable` have no result. Five requests returned HTTP 404 and four returned HTTP 403. Publication status remains unverified for these nine inputs.

## Reproduce and inspect the run

Run `conformance/run.sh --suite <pdpp>/packages/conformance-suite --out <empty dir>`. The launcher requires the clean suite checkout pinned in `run.sh`. That revision adds suite-owned intake to a merge of the two published commits used for the original measurement (`674ebef1a2`, `3493125f4b`). The rebuilt merge has the same Git tree as the original measurement's merge, `5eabde660e`.

The suite reads public GHCR artifacts and runs the connector source (pinned in `target.json`) on synthetic inputs. The rerun matched all **1,278** required rows in both the original `measured-1/assess/*/assessment.json` and `expected-results.json`, with zero verdict or reason differences. The canonical sorted row map has SHA-256 `00fac85ac8978c715e4590ed57d4638a343ea51f10a993e4beda5691ccd98ff0`. Replaying the original raw transcripts through the pinned suite also reproduced each normalized runtime document byte for byte.

The run directory contains the declaration bytes and registry index in `published/`, the raw stdout and exit status in `runtime/`, family and admissions results in `assess/`, and source-runner reports in `source/`. Check the retained files against `capture-sha256.txt` from that directory. `pin-check.txt` records all 60 manifest and declaration pin checks.

The original fixture run counts below come from `measured-1/runtime/<connector>/transcript.jsonl` (RECORD lines and SHA-256). Each run emitted DONE and exited 0, recorded in the same transcript and `exit.json`. Fresh runs emit new timestamps.

| Run | Synthetic input | RECORD lines | Original raw stdout SHA-256 prefix |
| --- | --- | ---: | --- |
| ical | suite fixture `fixtures/ical/synthetic.ics` | 2 | 451108eba55f9ac7 |
| twitter-archive | `connectors/twitter_archive/__fixtures__/archive-files` | 6 | 46f042d4df7d7cf2 |
| claude-code | `connectors/claude_code/fixtures/source-home/deviceA/claude-home` | 9 | fefc01e95ccb6592 |

## Required rows and admissions

| Scope | Required | Satisfied | Missing | Source |
| --- | ---: | ---: | ---: | --- |
| Source declaration, 60 connector entries | 1,260 | 896 | 364 | `expected-results.json`, `declaration/` keys |
| Collection runtime, 3 fixture runs | 18 | 6 | 12 | `expected-results.json`, `runtime/` keys |
| Measured total | 1,278 | 902 | 376 | `expected-results.json` |
| Declaration publisher, unassessed | 1 | 0 | 1 | `assess/decl-*/assessment.json`, distinct out-of-scope mandatory role record |
| Profile publisher, unassessed | 34 | 0 | 34 | `assess/decl-*/assessment.json`, distinct out-of-scope mandatory role records |
| Total missing, measured and unassessed | | | **411** | Measured missing rows plus the distinct unassessed publisher rows above |

Each runtime run satisfied 2 of 6 required rows (`expected-results.json`). Every source-declaration admission was ineligible for Registered (`assess/*/admissions.json`). The reports also name intake facts for maintainers to confirm, including reproduction and intake signature.

### Missing rows by cause

| Cause | Records | Count | Source |
| --- | --- | ---: | --- |
| Statement slot without a signed statement | 5.3-10, 5.R868-1 and S12-predicate-based-grant-scoping-4 for each declaration entry, plus S10-credential-handling-1 for each runtime run | 183 | `expected-results.json`, `input:statement-list` |
| Needs a deployment capture | 5.6-4 and S12-predicate-based-grant-scoping-4-m for each declaration entry | 120 | `expected-results.json`, `control:observedPeriodRecords` and `control:observedDerivedDeclarations` |
| Optional member absent and read as unreadable (G8) | 6.17-1 for each declaration entry | 60 | `expected-results.json`, `input:artifact:source-declaration` |
| Output had no record that could exercise the rule | 4.6-1a (delete) and 4.6-5a (compound or non-ASCII key) for each runtime run | 6 | `expected-results.json`, `input:artifact:collection-runtime` |
| Receiver's interface | 4.2-2a for each runtime run | 3 | `expected-results.json`, `control:families.resources` |
| Publisher roles outside assessment scope | Declaration publisher 5.5-4 and the 34 profile-publisher rows | 35 | `assess/decl-*/assessment.json`, distinct out-of-scope mandatory publisher rows |
| Product failures | 4.6-3 on `meta` and `spotify`, 5.3-5 and 5.R875-1 on `steam` | 4 | `expected-results.json`, Fail |
| **Total** | | **411** | Sum of the rows above |

## Product findings (Fail, real product bugs; not fixed here)

Each is a Fail of the suite's declaration check on the published bytes, confirmed by the source runner on the same
bytes. The source manifests at 308abe370f have the same schemas.

1. **`meta` 0.4.52** (declaration digest `sha256:bdc4a44d...b181`): stream `post_likes` has
   `primary_key: ["post_id", "liker_ordinal"]`, and `liker_ordinal` is `{"type": "integer"}`. Core 4.6-3: "Each
   primary-key field's schema type MUST be exactly `string`". Suite: `4.6-3: violation present`; source runner
   `/streams/2/primary_key primary-key-must-be-required-string`.
2. **`spotify` 0.1.70** (`sha256:116a037e...a534`): stream `saved_tracks`, `primary_key: ["id"]`, `id` is
   `{"type": ["string", "null"]}`. Same rule ("not a type array such as `["string","null"]`"). Same two outputs, at
   `/streams/2/primary_key`.
3. **`steam` 0.1.34** (`sha256:c0023ddb...3460`): `owned_games` and `recently_played_games` both set
   `consent_time_field: "rtime_last_played"` with schema type `["integer", "null"]` (epoch seconds). Core 5.3-5
   and 5.R875-1 require a `date` or `date-time` string. Both stream mismatches are in the same two failing rule
   rows in `expected-results.json`. The source runner reports `/streams/1/consent_time_field` as invalid
   (`source/steam/report.json`). The source manifest shows the two mappings at
   `connectors/steam/manifest.json:155–164,210–212,224–233,279–281` at `308abe370f`.

## Diff from the prediction, and why

| Record | Predicted | Measured | Investigation |
| --- | --- | --- | --- |
| 4.6-3 | pass on all | fail on `meta`, `spotify` | The published keys have an integer or nullable field (product findings 1 and 2). |
| 5.3-5, 5.R875-1 | pass or N/A | fail on `steam` | Both consent-time fields are nullable integers (product finding 3). |
| 5.6-4 | pass or N/A | not run (`control:observedPeriodRecords`) | The case needs captured owner-page records from a deployment (`CapturedSyntheticPeriodRecord`). A published file cannot give them; the reads are DataConnect's. |
| 6.17-1 | pass or N/A | not run (`input:artifact:source-declaration`) | `selection_presets` is optional (Core line 782) and no published declaration has it. `presetStreamNames` (`src/tests/v1-10-migrate-sourceartifacts.ts`) returns `unreadable` when the member is absent, so an absent optional member reads as a missing artefact. Suite defect, gap G8. |
| 5.R936-1 | not run | not applicable (`capability:core-936`) | The plan conditions it on a provider-native source id; these sources are not provider-native. Counts as satisfied. |
| 5.R798-1, 5.R798-3, 5.5-x, 5.4-4-sd | pass | not applicable | Conditions (language maps, `$schema`/`$ref` use, field display) do not hold. Satisfied either way. |
| Source runner | not-tested, declaration pass | 9 `not-tested` without declaration issues, 48 `not-tested` with a declaration issue, 3 `fail` (`scoreboard.json`, from `source/*/report.json`) | The 48 (and the 3) carry `unverified-consent-time-schema`: the consent-time property has `x_pdpp_role` (one also `x_pdpp_type`), which is not in the runner's `simpleConsentTimeKeywords` (`src/source/declaration.ts:249`), so the runner will not decide the type. JSON Schema 2020-12 treats an unknown keyword as an annotation. Suite strictness, gap G9; the assessment family case decided the same rule (5.R875-1 pass on these). |
| Admissions, runtime runs | source-declaration blockers only | also "6 assertion rows are unplanned ..." and "Record outcomes, counts, or exit code do not match the trusted plan" | Admissions plans only `source-declaration` among the external actors (`src/report/admissions.ts:21,820`), so collection-runtime rows in the same report make the source-declaration admission fail. Gap G5. |
| Admissions, all | items 6a, 7, 8, 8a | also 1, 3, 4, reproduction and intake signature | Intake facts were left unset on purpose: they are maintainers' to confirm, not the kit's. |
| collection-runtime | 2 of 6 | 2 of 6 | As predicted. |

## Provenance of the passes

The suite verifies the published declaration bytes against the kit digest before assessment. It captures the raw fixture stdout, takes primary keys from the verified declaration and wraps the RECORD messages for the existing runtime case. The measurement reports have no capture-origin tag or standard evidence pack, so these passes remain ineligible for promotion under PROMOTION-CHECKS P1.

## Contract gaps

| Id | Gap | Effect here | Proposed fix |
| --- | --- | --- | --- |
| G1 | The B1 `target.json` schema (7ac4b9605c) has no member for published documents or connector runs, and requires `discoveryUrl` with at least one of AS or RS. | This kit's `target.json` is not B1-valid; a publisher or runtime-only product cannot write one. | Add `documents[]` (registry reference + sha256) and `runtimeRuns[]`; make `discoveryUrl` required only when an AS or RS role is claimed. |
| G2 | The suite takes a declaration and a runtime output only through a TypeScript adapter module (`families.sourceArtifacts`, `families.publisherDocuments`). Section 2 says a kit has no TypeScript. | Connector intake now reads a URL and verifies the declaration pin; the case evidence is untagged. | Read both from `target.json` by URL or registry reference + sha256, as the source runner already does for declarations, and tag rows `product-capture`. |
| G3 | No control for one collection run. No launcher verb or route runs a connector, and the runtime-record check reads a pre-assembled `{streams, records}` document instead of a run transcript. | Connector intake captures stdout and wraps the RECORD lines using the primary keys in the pinned declaration. | A `collect` control: the suite spawns `launch collect --input <suite fixture>` (or the connector entry the profile names), writes `START`, captures stdout itself, and reads primary keys from the pinned declaration. |
| G4 | `pdpp-conformance --target` refuses a target with no Core role (`validateTargetRoles`, `src/report/result.ts:2101`). | Connector intake calls `assessFamilies` directly and emits a measurement report. | Accept a target whose roles are external actors only. |
| G5 | Admissions knows only `source-declaration` among external actors; collection-runtime, declaration-publisher and profile-publisher have no admission role, and their rows break the source-declaration admission. | Runtime runs show source-declaration as having unplanned rows. | Add admission roles for every external actor, or plan rows of unclaimed actors as other-party. |
| G6 | The source runner reads only an HTTPS or loopback URL and follows no redirects; it cannot read an OCI registry, where this product publishes. | Connector intake reads the public registry, checks the pins and serves the bytes on loopback. | A registry reference (`oci://repo@sha256:...`) as a declaration location. |
| G7 | 4.2-2a is filed under `collection-runtime`, but its duty falls on "a profile-defined ingest or write interface that receives" the record: here DataConnect's `POST /v1/ingest/:stream`. | Counted as missing for a party that cannot meet it. | Move it to the receiving server's role, or plan it as other-party. |
| G8 | 6.17-1 is Not run when the optional `selection_presets` is absent. | 60 Not run rows in `expected-results.json` even though the member is optional. | Absent member: not applicable (or pass, vacuously). |
| G9 | The source runner will not decide a consent-time type when the property has an unknown annotation keyword. | 51 of 60 entries carry `unverified-consent-time-schema` (48 `not-tested`, 3 `fail`, in `scoreboard.json` from `source/*/report.json`). | Ignore unknown keywords, as JSON Schema 2020-12 does, or list `x_*`. |
| G10 | profile-publisher has no answer for "this profile defines none of these features"; `answers.json` `features-not-offered` is not read for publisher roles. | 34 out-of-scope mandatory rows in `assess/decl-*/assessment.json` for the publisher role. The Collection Profile defines no evidence procedure, processing permission or RS binding. | Condition the profile-publisher records on what the profile defines, as Core conditions are planned for other roles. |
| G11 | declaration-publisher (5.5-4) never enters scope: a supplied declaration puts only `source-declaration` in scope (`src/suite.ts:386`). | Its statement slot is never asked for. | Put `declaration-publisher` in scope with the declaration. |
| G12 | The expected-results file is keyed by rule id; this kit has one result per connector entry and rule. | `expected-results.json` keys are `<document>:<rule id>`. | A document dimension in the expected file. |
| L160 | Ledger L160 (client entry and owner step from config and script; refuse a grant from a route the product does not offer). | Not exercised: data-connectors has no client and no owner step of its own; the owner's steps are DataConnect's screens. Nothing in this kit can obtain a grant. | None for this kit. |

## Not done

- Network and browser connectors were not run (no fixture route in the deployed setup; see ROLE-MAP.md section 1).
- The connector ran from source at 308abe370f, not from the installed OCI bundle.
- Statements are drafts and unsigned; nothing was signed.
