# Conformance kit for the connectors

This kit lets the PDPP conformance suite (`packages/conformance-suite` in PDP-Connect/pdpp) check the connectors in this repository. The kit supplies files. The suite owns the rules, the test servers and the verdicts.

## What is checked

- **Source declarations:** the published declaration of the newest version of every connector, as people install it. Two connectors for one service can publish the same declaration; it is checked once. A change to a connector is therefore checked after it is published, not in its own pull request, and a repaired declaration turns the check green once it is published.
- **Collection:** one connector, `ical`, runs against `fixtures/ical-basic` from this checkout, and its records are compared with its published declaration. No other connector runs here.

A connector reads a platform and writes records. It is not an authorization server, a resource server or a client, so the rules for those roles do not apply.

## Files

| File | Purpose |
| --- | --- |
| `../suite.env` | The commit of the suite |
| `declaration.json` | The roles and the product. `product.version` is the version in the root `package.json`; a test checks it |
| `parameters.json` | The run. `subjects` is written by `generate-subjects.mjs`; do not edit it by hand |
| `generate-subjects.mjs` | Reads the signed connector catalogue and lists the declaration of each newest version |
| `launch` | `prepare` (checks the checkout, installs dependencies), `collect` (runs `ical`), `release` |
| `passing.json` | The rules that must keep passing |
| `check-result.mjs` | Compares a run with `passing.json` |
| `PRODUCT-FINDINGS.md` | Connector defects the review of the kit found, for the connector owners |

## Run it

CI runs it weekly and on pull requests that touch it (`.github/workflows/connector-conformance.yml`). To run it here, commit your changes, check out the suite at the commit in `../suite.env`, install its dependencies, then:

```sh
product=/path/to/data-connectors
node "$product/conformance/v3/generate-subjects.mjs"
node --import tsx src/run/main.ts run --product "$product/conformance/v3" \
  --pin "product=$(git -C "$product" rev-parse HEAD)" --out /path/to/new-empty-dir
node "$product/conformance/v3/check-result.mjs" /path/to/new-empty-dir
```

`prepare` refuses changed or untracked files, except `parameters.json`.

## Read the result

- The run ends with exit code 2 while some rules have no result. Those rules need a signed statement, or something this run does not have: a test server that stores records, a consent screen, a platform to compare field names with, or data that `ical` never sends (deletes, keys of several parts).
- `run.json` has two notes about `ical` that are not verdicts. Its record keys are hashes, so the suite cannot find them in the calendar file. When the calendar cannot be read, it reports the skipped stream and an empty `covered` list, and ends with exit code 0.

## When the suite moves on

`.github/workflows/follow-conformance-suite.yml` opens a pull request with the new suite commit and measures it. If a rule fails, read it and fix the connector. If more rules pass, record them with `node conformance/v3/check-result.mjs RESULT_FOLDER --record`.
