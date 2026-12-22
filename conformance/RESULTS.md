# Measured PDPP connector conformance

- Suite revision: `14c1ff4c62eecbac672202bb3dee13fa403f69e9`
- Core text: [v0.1.0 frozen text](https://github.com/PDP-Connect/pdpp/blob/14c1ff4c62eecbac672202bb3dee13fa403f69e9/packages/conformance-suite/spec/spec-core.md)
- Source: [CI run 51013896848](https://github.com/PDP-Connect/data-connectors/actions/runs/51013896848)
- Measurement completed: 2026-12-22 UTC

Across 61 connector kits: **513 pass, 0 fail, 556 not run.**

These are scoped observations, chiefly about published declarations. Not-run and not-applicable records are not passes; roles outside the kit are not assessed. A declaration check does not mean the connector ran.

| Connector | Published version | Pass | Fail | Not run | Not-run reason codes |
| --- | --- | ---: | ---: | ---: | --- |
| amazon | 0.2.44 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| anthropic | 0.2.87 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| anthropic-live | 0.4.4 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| apple-contacts | 0.1.33 | 7 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| apple-health | 0.2.18 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| apple-photos | 0.1.38 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| character-ai | 0.1.20 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| chase | 0.2.37 | 10 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| chatgpt | 0.3.37 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| claude-code | 0.3.41 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| codex | 0.3.24 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| coros-browser | 0.1.15 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| discord-browser | 0.1.31 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| doordash | 0.2.41 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| facebook | 0.1.23 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| fitbit | 0.1.17 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| garmin-browser | 0.1.20 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| github-browser | 0.3.34 | 6 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| gmail | 0.2.39 | 10 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| google-calendar | 0.1.37 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| google-contacts | 0.1.31 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| google-maps | 0.1.31 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| google-takeout | 0.1.37 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| groupme | 0.1.34 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| heb | 0.6.43 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| ical | 0.1.34 | 10 | 0 | 16 | `blocked-by:4.6-1a`, `control:ingest`, `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:delete-record`, `input:deployed-consent-ui`, `input:non-ascii-or-compound-key`, `input:platformFieldNames`, `input:signed-statement` |
| icloud-notes | 0.1.55 | 6 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| imessage | 0.1.35 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| instinct | 0.1.20 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| jellyfin | 0.2.34 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| linkedin | 0.3.55 | 6 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| meta | 0.4.53 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| mountain-project | 0.1.11 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| muse | 0.1.24 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| netflix-export | 0.1.40 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| notion | 0.1.34 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| oura | 0.1.37 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| oura-browser | 0.1.64 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| perplexity | 0.1.20 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| polar-flow | 0.1.12 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| readwise | 0.1.6 | 6 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| reddit | 0.4.22 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| shopify | 0.2.51 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| slack-browser | 0.1.19 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| spotify | 0.1.71 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| steam | 0.1.37 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| strava | 1.0.43 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| strava-browser | 0.1.62 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| tiktok | 0.3.25 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| twitter-archive | 0.1.34 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| uber | 1.0.43 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| usaa | 0.2.38 | 10 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| venmo | 0.2.42 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| whatsapp | 0.2.38 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| whatsapp-web | 0.1.21 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| wholefoods | 0.3.58 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| whoop | 0.1.39 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| whoop-browser | 0.1.14 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| x-browser | 0.1.33 | 8 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| ynab | 0.3.43 | 9 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
| youtube | 0.2.67 | 6 | 0 | 9 | `control:observedDerivedDeclarations`, `control:observedPeriodRecords`, `input:deployed-consent-ui`, `input:platformFieldNames`, `input:signed-statement` |
