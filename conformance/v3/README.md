# Conformance kit, contract `/3`

This kit gives the PDPP conformance suite the 60 published connector declarations to check, and runs one connector, `ical`, so the suite can judge what it collects. It supplies files only; the suite owns cases, peers and verdicts.

## Role

`collection-runtime` plus `source-declaration`. A connector in this repository reads a platform's interface and writes RECORD envelopes. It is not an authorization server, resource server or client. The contract (section 4.10) gives that role a `collect` verb, an upstream peer serving recorded responses, and a published source declaration as the subject.

## Files

- `declaration.json`: roles, product, and the two capability answers (no processing permissions, no extension profiles).
- `parameters.json`: pins, the 60 published source declarations (OCI blobs under `ghcr.io/pdp-connect/connector/<name>`, each pinned by digest; the list came from the measured scoreboard in #860), and one collect run (`ical`).
- `launch`: verbs `prepare` (install dependencies at the repository root if missing), `collect` (start `connectors/ical/index.ts` with the Collection Profile START message, reading its calendar from the suite's upstream peer at `/calendar.ics`), `up` and `release`.
- `fixtures/ical-basic/calendar.ics`: four synthetic events: the original UTC event, a zoned recurring event with a folded description, its moved override, and a true all-day event.

`up` is a compatibility placeholder that answers the suite's health check. It is not a collector and a successful health check is not collection evidence.

## Run

From a suite checkout at the commit in `parameters.json` (`pins.suite`), with its dependencies installed:

```sh
product=/path/to/data-connectors
product_sha=$(git -C "$product" rev-parse HEAD)
node --import tsx src/run/main.ts run --product "$product/conformance/v3" \
  --pin "product=$product_sha" --executor suite --out /path/to/new-empty-dir
```

Run under `nice -n 19`. The launcher needs `node` and `git` on its fixed `PATH`, and repository dependencies (`prepare` runs `npm ci --ignore-scripts` if absent). `prepare` refuses modified or untracked product files and reports the actual checkout SHA as its final stdout line, `{"built":{"product":"…"}}`. The kit's historical product pin is not a claim about a later checkout.

## What a run shows today

The older run reported in the pull request reached the placeholder health check but did not execute `collect`. The current suite pin and this expanded fixture need an exact run receipt before a collection claim can be made. Checking 60 published source declarations does not mean 60 connector binaries ran.

The fixture can populate every declared `events` field across its four events. The override supplies `RECURRENCE-ID`, but the current connector reads it as another event with the same UID and a different DTSTART. This fixture does not establish recurrence expansion or stable occurrence identity.

## Older kit

The earlier file-input kit (PRs #860, #861, unmerged) is a separate runner invocation against an older suite pin. Its how-to describes that runner and does not apply to `/3`, so it is not folded in.
