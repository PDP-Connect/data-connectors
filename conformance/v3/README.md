# Conformance kit, contract `/3`

This kit gives the PDPP conformance suite the 60 published connector declarations to check, and runs one connector, `ical`, so the suite can judge what it collects. It supplies files only; the suite owns cases, peers and verdicts.

## Role

`collection-runtime` plus `source-declaration`. A connector in this repository reads a platform's interface and writes RECORD envelopes. It is not an authorization server, resource server or client. The contract (section 4.10) gives that role a `collect` verb, an upstream peer serving recorded responses, and a published source declaration as the subject.

## Files

- `declaration.json`: roles, product, and the two capability answers (no processing permissions, no extension profiles).
- `parameters.json`: pins, the 60 published source declarations (OCI blobs under `ghcr.io/pdp-connect/connector/<name>`, each pinned by digest; the list came from the measured scoreboard in #860), and one collect run (`ical`).
- `launch`: verbs `prepare` (install dependencies at the repository root if missing), `collect` (start `connectors/ical/index.ts` with the Collection Profile START message, reading its calendar from the suite's upstream peer at `/calendar.ics`), `up` and `release`.
- `fixtures/ical-basic/calendar.ics`: the recorded response, a synthetic one-event calendar.

`up` is a placeholder. Connectors are not a server, but the runner on suite commit `e12bad607e` refuses a throwaway kit with no `up`, and the schema then requires `listeners` and `addresses`. The launcher serves an empty directory on one allocated port to answer the health check.

## Run

From a suite checkout at the commit in `parameters.json` (`pins.suite`), with its dependencies installed:

```sh
node --import tsx src/run/main.ts run --product /path/to/data-connectors/conformance/v3 \
  --executor suite --out /path/to/new-empty-dir
```

Run under `nice -n 19`. The launcher needs `node` on the suite's fixed `PATH`, and a repository `node_modules` (`prepare` runs `npm ci --ignore-scripts` if absent).

## What a run shows today

See the pull request. The product starts and answers its health check; the suite then stops before any collect run, because its own target for a kit is built for a server (`src/targets/kit-target.ts`) and the trunk has no collect executor. Nothing here was changed to hide that.

## Older kit

The earlier file-input kit (PRs #860, #861, unmerged) is a separate runner invocation against an older suite pin. Its how-to describes that runner and does not apply to `/3`, so it is not folded in.
