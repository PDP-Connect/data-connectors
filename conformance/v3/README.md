# Conformance kit, contract `/3`

This template generates one disposable kit per published connector. A generated declaration identifies the published connector key and the exact declaration version, not the repository package. Only the iCal kit offers collection. The suite owns cases, peers and verdicts; its pinned iCal collect executor leaves iCal's other roles not run.

## Role

`collection-runtime`, `declaration-publisher` and `source-declaration`. A connector in this repository reads a platform's interface and writes RECORD envelopes. It is not an authorization server, resource server or client. The contract (section 4.10) gives that role a `collect` verb, an upstream peer serving recorded responses, and a published source declaration as the subject.

## What is collected and what is declaration-only

- Collected: `ical` only, in the run `ical-basic` (`parameters.json` `collect.runs`), on `fixtures/ical-basic`.
- Declaration-only: every other generated subject. Inspect `plan.json` for the actual count; reading declarations does not run connector binaries.

See [the four capture-dependent Core records](EVIDENCE-INPUTS.md) for what this kit can measure and who supplies the missing observations.

## Files

- `declaration.json`: roles, product, and the two capability answers (no processing permissions, no extension profiles). `product.version` in this template is the repository version. The generated kit replaces both name and version with the subject's published identity.
- `parameters.json`: pins, the subjects, and one collect run. The subjects are generated; do not edit them by hand.
- `published-declarations.json`: the record of published source-declaration digests, one entry per connector version (`connector_key`, `version`, `digest`). It was seeded from the subjects measured for #860; this repository has no other committed record of them (the publish workflow reports each digest only in its run output). Add an entry when a version is published.
- `generate-subjects.mjs`: builds the subjects from each `connectors/<folder>/manifest.json` (`connector_key`, `version`) and the record. It never invents a digest. `--write` rewrites `parameters.json`; `--check` fails unless `parameters.json` equals the output and every subject has a recorded digest for its manifest version with no digest shared by two connectors; `--check-equal` checks only equality.
- `generate-subjects.test.mjs`: `node --test conformance/v3/generate-subjects.test.mjs`. The publication test is marked `todo` until the record catches up (below).
- `launch`: verbs `prepare`, `up`, `collect`, `release` (and `down`, the same as `release`).
- `fixtures/ical-basic/calendar.ics`: four synthetic events: a UTC event, a zoned recurring event with a folded description, its moved override, and an all-day event.
- `PRODUCT-FINDINGS.md`: connector defects the kit review found, for the connector owners.

## Subjects that lag the manifests

`generate-subjects.mjs --check` currently fails, and that failure is the record of what is out of date:

- Every subject uses its manifest version: each digest was read from the published artifact's `config.json` and checked against the hash of its `source-declaration.json` referrer blob.
- 3 pairs share one digest: anthropic and anthropic-live, oura and oura-browser, strava and strava-browser. Each pair names one `source.id`, and `scripts/build-connector-oci-artifact.mjs` builds one declaration per source, so the shared bytes may be correct; the owner decides whether the suite should take one subject per source or per connector.

To fix a lagging subject, add the published digest for the manifest version to `published-declarations.json` (the `source_declaration_digest` in the published artifact's `config.json`), then run `node conformance/v3/generate-subjects.mjs --write`.


## Launcher

- `prepare` refuses any modified or untracked file in the checkout, the kit included. It then checks the subjects against the generator, runs `npm ci --ignore-scripts` at the repository root unless `node_modules` was installed from the current `package-lock.json` (it keeps the lockfile hash in `node_modules/.conformance-lock-sha256`), and prints the checkout SHA as its final stdout line, `{"built":{"product":"…"}}`.
- `up` needs `PDPP_STATE_DIR`. It starts a responder that answers `GET /` with 200 for the health check and serves no files, and records its PID in `$PDPP_STATE_DIR/up.pid`. It is not a collector, and a passing health check is not collection evidence.
- `collect` replaces the shell with `node connectors/ical/index.ts`, so a signal to the launcher reaches node. It reads its calendar from the upstream peer at `/calendar.ics`.
- `release` and `down` stop the process `up` recorded.

## Product pin

`pins.product` in `parameters.json` is the commit the kit was last measured against. A run tests the checkout it is started from: pass `--pin "product=<sha>"` with that checkout's SHA (below), and `prepare` reports the SHA it built. Update `pins.product` when a new run receipt is recorded for a later commit.

## Run

From a suite checkout at the commit in `parameters.json` (`pins.suite`), with its dependencies installed:

```sh
product=/path/to/data-connectors
product_sha=$(git -C "$product" rev-parse HEAD)
node --import tsx src/run/main.ts run --product "$product/conformance/v3" \
  --pin "product=$product_sha" --executor suite --out /path/to/new-empty-dir
```

Run under `nice -n 19`. The launcher needs `node` and `git` on its fixed `PATH`.

## What a run shows today

The older run reported in the pull request reached the placeholder health check but did not execute `collect`. The current suite pin and this fixture need an exact run receipt before a collection claim can be made.

The fixture can populate every declared `events` field across its four events. The override supplies `RECURRENCE-ID`, but the current connector reads it as another event with the same UID and a different DTSTART (`PRODUCT-FINDINGS.md`, item 3). This fixture does not establish recurrence expansion or stable occurrence identity.

## Unsigned maker statement drafts

`../statements/README.md` and `../statements/slots/` hold one unsigned draft for each of five maker-evidence records per published connector. They do not change the measured result and the pinned declaration executor does not consume them.

Use only `ready` entries for maintainer review. Verify the actual declaration bytes and exact subject binding before signing. Never send this entire tree of placeholders and `not-ready` entries to a signer.

## Older kit

PR #860's how-to-run page is folded in as conformance/HOW-TO-RUN.md, rewritten to the one run command. Its older kit files are dropped, not carried: run.sh, target.json, answers.json, expected-results.json, MEASURED.md, PREDICTION.md, ROLE-MAP.md, conformance/README.md, statements/drafts/*.
