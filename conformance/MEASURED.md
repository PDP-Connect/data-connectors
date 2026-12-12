# Measured

Run: `conformance/run.sh --suite <pdpp>/packages/conformance-suite --out ~/.tmp/after-vana/connectors/measured-1`,
2026-12-12 06:07-06:10 UTC, on the desktop with `nice -n 19`. Product: data-connectors 308abe370f. Suite: pdpp
`after/thin-suite-1212` 674ebef1a2 merged locally with `after/publishers-1212` 3493125f4b (merge 5eabde660e, not
pushed). No VM: nothing here needs a running runtime at scale (three connector runs of a few records each).

Inputs: 60 SourceDeclarations read from `ghcr.io/pdp-connect/connector/<key>` as OCI referrers; each byte string
matched the digest pinned in `target.json` (`pin-check.txt`: 60 pinned). 9 connectors in the index have no published
artifact at their manifest version (registry answered 403 or 404: `target.json` `notPublished`). Three file-input
connectors ran on synthetic input and each exited 0 after `DONE`:

| Run | Input | Records | Raw stdout SHA-256 (prefix) |
| --- | --- | --- | --- |
| ical | synthetic `.ics`, 2 events | 2 | 451108eba55f9ac7 |
| twitter-archive | `connectors/twitter_archive/__fixtures__/archive-files` (committed, synthetic) | 6 | 46f042d4df7d7cf2 |
| claude-code | `connectors/claude_code/fixtures/source-home/deviceA/claude-home` (committed, synthetic) | 9 | fefc01e95ccb6592 |

## Admissions count

Required = MUST and MUST NOT records of the role. Satisfied = pass, or Not applicable because a Core condition does not
hold (as admissions counts them). Every number comes from the suite's `assessment.json` and `admissions.json`.

| Role | Required | Satisfied | Missing | Prediction (satisfied) |
| --- | --- | --- | --- | --- |
| source-declaration, 57 of 60 declarations | 21 | 15 | 6 | 16 |
| source-declaration, `meta` 0.4.52 and `spotify` 0.1.70 | 21 | 14 | 7 | 16 |
| source-declaration, `steam` 0.1.34 | 21 | 13 | 8 | 16 |
| collection-runtime (each of 3 runs, same result) | 6 | 2 | 4 | 2 |
| declaration-publisher | 1 | 0 | 1 | 0 |
| profile-publisher | 34 | 0 | 34 | 0 |

Registered eligible: no, for every run. Blockers other than missing records are intake facts only maintainers set
(items 1, 3, 4, 7, 8, 8a, and the reproduction and intake-signature checks of 6a).

### Missing, by cause (all 60 declarations, all 3 runs)

| Cause | Records | Count |
| --- | --- | --- |
| Statement not signed (drafts in `statements/drafts/`, never fed) | 5.3-10, 5.R868-1, S12-predicate-based-grant-scoping-4 (x60); S10-credential-handling-1 (x3); 5.5-4 | 184 |
| Needs a deployment capture a published document cannot give | 5.6-4 (`observedPeriodRecords`), S12-predicate-based-grant-scoping-4-m (`observedDerivedDeclarations`) (x60) | 120 |
| Suite defect: optional member absent read as unreadable (gap G8) | 6.17-1 (x60) | 60 |
| Output had no record that could break the rule | 4.6-1a (no delete), 4.6-5a (no compound or non-ASCII key) (x3) | 6 |
| Other party's interface (DataConnect ingest) | 4.2-2a (x3) | 3 |
| Role has no path into the assessment | declaration-publisher (1), profile-publisher (34) | 35 |
| **Product fails** | 4.6-3 on `meta`, 4.6-3 on `spotify`, 5.3-5 and 5.R875-1 on `steam` | 4 |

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
3. **`steam` 0.1.34** (`sha256:c0023ddb...3460`): stream `owned_games`, `consent_time_field: "rtime_last_played"`,
   `{"type": ["integer", "null"]}` (epoch seconds). Core 5.3-5 and 5.R875-1 require a `date` or `date-time` string.
   Suite: both records `violation present`; source runner `/streams/1/consent_time_field invalid-consent-time-field`.

Why the publisher let them through: its pre-publish check is the PDPP reference contract's validator, generated at a
pinned commit into `packages/connector-installer-core/pdpp-source-contract.mjs`. That validator checks that
`primary_key` and `consent_time_field` name declared fields (lines 471-472) but not their types, so a Core type rule
can only be caught by the suite.

## Diff from the prediction, and why

| Record | Predicted | Measured | Investigation |
| --- | --- | --- | --- |
| 4.6-3 | pass on all | fail on `meta`, `spotify` | Product findings 1, 2. My prediction trusted the publisher's validator; it does not check key types. |
| 5.3-5, 5.R875-1 | pass or N/A | fail on `steam` | Product finding 3, same cause. |
| 5.6-4 | pass or N/A | not run (`control:observedPeriodRecords`) | The case needs captured owner-page records from a deployment (`CapturedSyntheticPeriodRecord`). A published file cannot give them; the reads are DataConnect's. |
| 6.17-1 | pass or N/A | not run (`input:artifact:source-declaration`) | `selection_presets` is optional (Core line 782) and no published declaration has it. `presetStreamNames` (`src/tests/v1-10-migrate-sourceartifacts.ts`) returns `unreadable` when the member is absent, so an absent optional member reads as a missing artefact. Suite defect, gap G8. |
| 5.R936-1 | not run | not applicable (`capability:core-936`) | The plan conditions it on a provider-native source id; these sources are not provider-native. Counts as satisfied. |
| 5.R798-1, 5.R798-3, 5.5-x, 5.4-4-sd | pass | not applicable | Conditions (language maps, `$schema`/`$ref` use, field display) do not hold. Satisfied either way. |
| Source runner | not-tested, declaration pass | 9 as predicted; 48 declaration `not-tested`; 3 `fail` | The 48 (and the 3) carry `unverified-consent-time-schema`: the consent-time property has `x_pdpp_role` (one also `x_pdpp_type`), which is not in the runner's `simpleConsentTimeKeywords` (`src/source/declaration.ts:249`), so the runner will not decide the type. JSON Schema 2020-12 treats an unknown keyword as an annotation. Suite strictness, gap G9; the assessment family case decided the same rule (5.R875-1 pass on these). |
| Admissions, runtime runs | source-declaration blockers only | also "6 assertion rows are unplanned ..." and "Record outcomes, counts, or exit code do not match the trusted plan" | Admissions plans only `source-declaration` among the external actors (`src/report/admissions.ts:21,820`), so collection-runtime rows in the same report make the source-declaration admission fail. Gap G5. |
| Admissions, all | items 6a, 7, 8, 8a | also 1, 3, 4, reproduction and intake signature | Intake facts were left unset on purpose: they are maintainers' to confirm, not the kit's. |
| collection-runtime | 2 of 6 | 2 of 6 | As predicted. |

## Provenance of the passes

Every pass above rests on bytes the product produced and the suite read: the published declaration bytes (pinned by
the registry's own content digest) and the connector's raw stdout. But no evidence row carries `origin` (for example
`publisher/runtime-record-envelope@4.6-2`: `"source": "Captured runtime output (SHA-256 27f254f4...)"`, no origin), and
the runtime-output document the check reads is the shim's wrapping of the raw stdout lines, not the raw stdout. So
PROMOTION-CHECKS P1 would refuse every one of these passes until the suite captures them itself (gaps G2, G3).

## Contract gaps

| Id | Gap | Effect here | Proposed fix |
| --- | --- | --- | --- |
| G1 | The B1 `target.json` schema (7ac4b9605c) has no member for published documents or connector runs, and requires `discoveryUrl` with at least one of AS or RS. | This kit's `target.json` is not B1-valid; a publisher or runtime-only product cannot write one. | Add `documents[]` (registry reference + sha256) and `runtimeRuns[]`; make `discoveryUrl` required only when an AS or RS role is claimed. |
| G2 | The suite takes a declaration and a runtime output only through a TypeScript adapter module (`families.sourceArtifacts`, `families.publisherDocuments`). Section 2 says a kit has no TypeScript. | The shim `documents-target.mts` passes pinned bytes through; the case evidence is untagged. | Read both from `target.json` by URL or registry reference + sha256, as the source runner already does for declarations, and tag rows `product-capture`. |
| G3 | No control for one collection run. No launcher verb or route runs a connector, and the runtime-record check reads a pre-assembled `{streams, records}` document instead of a run transcript. | The shim plays the host side of the run protocol and wraps the RECORD lines; the primary keys come from the published declaration. | A `collect` control: the suite spawns `launch collect --input <suite fixture>` (or the connector entry the profile names), writes `START`, captures stdout itself, and reads primary keys from the pinned declaration. |
| G4 | `pdpp-conformance --target` refuses a target with no Core role (`validateTargetRoles`, `src/report/result.ts:2101`). | The shim calls `assessFamilies` directly; no evidence pack is written. | Accept a target whose roles are external actors only. |
| G5 | Admissions knows only `source-declaration` among external actors; collection-runtime, declaration-publisher and profile-publisher have no admission role, and their rows break the source-declaration admission. | Runtime runs show source-declaration as having unplanned rows. | Add admission roles for every external actor, or plan rows of unclaimed actors as other-party. |
| G6 | The source runner reads only an HTTPS or loopback URL and follows no redirects; it cannot read an OCI registry, where this product publishes. | The shim reads the registry by digest and serves the bytes on loopback. | A registry reference (`oci://repo@sha256:...`) as a declaration location. |
| G7 | 4.2-2a is filed under `collection-runtime`, but its duty falls on "a profile-defined ingest or write interface that receives" the record: here DataConnect's `POST /v1/ingest/:stream`. | Counted as missing for a party that cannot meet it. | Move it to the receiving server's role, or plan it as other-party. |
| G8 | 6.17-1 is Not run when the optional `selection_presets` is absent. | 60 missing records no product action can fix. | Absent member: not applicable (or pass, vacuously). |
| G9 | The source runner will not decide a consent-time type when the property has an unknown annotation keyword. | 51 of 60 declarations carry `unverified-consent-time-schema` in the source runner (48 `not-tested`, 3 also `fail`). | Ignore unknown keywords, as JSON Schema 2020-12 does, or list `x_*`. |
| G10 | profile-publisher has no answer for "this profile defines none of these features"; `answers.json` `features-not-offered` is not read for publisher roles. | 34 missing for the Collection Profile, which defines no evidence procedure, processing permission or RS binding. | Condition the profile-publisher records on what the profile defines, as Core conditions are planned for other roles. |
| G11 | declaration-publisher (5.5-4) never enters scope: a supplied declaration puts only `source-declaration` in scope (`src/suite.ts:386`). | Its statement slot is never asked for. | Put `declaration-publisher` in scope with the declaration. |
| G12 | The expected-results file is keyed by rule id; a kit that publishes 60 declarations has one result per declaration and rule. | `expected-results.json` keys are `<document>:<rule id>`. | A document dimension in the expected file. |
| L160 | Ledger L160 (client entry and owner step from config and script; refuse a grant from a route the product does not offer). | Not exercised: data-connectors has no client and no owner step of its own; the owner's steps are DataConnect's screens. Nothing in this kit can obtain a grant. | None for this kit. |

## Not done

- Network and browser connectors were not run (no fixture route in the deployed setup; see ROLE-MAP.md section 1).
- The connector ran from source at 308abe370f, not from the installed OCI bundle.
- Statements are drafts and unsigned; nothing was signed.
- No GCP VM was created. `gcloud compute instances list --account=tim@opendatalabs.xyz --project=corsali-development
  --filter="labels.purpose=pdpp-conf-offload AND name~connectors"` lists none; the 19 other
  `pdpp-conf-offload` VMs belong to other builders and were not touched.
