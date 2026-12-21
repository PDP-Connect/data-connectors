# Measured PDPP connector conformance

- Suite revision: `b779c0b35087859f647fb944e8e6cddc4dde7767`
- Core text: [v0.1.0 frozen text](https://github.com/PDP-Connect/pdpp/blob/b779c0b35087859f647fb944e8e6cddc4dde7767/packages/conformance-suite/spec/spec-core.md)
- Source: [CI run 50733950728](https://github.com/PDP-Connect/data-connectors/actions/runs/50733950728)
- Measurement completed: 2026-12-21 UTC

Across 61 connector kits: **452 pass, 0 fail, 678 not run.**

These are scoped observations, chiefly about published declarations. Not-run and not-applicable records are not passes; roles outside the kit are not assessed. A declaration check does not mean the connector ran.

| Connector | Published version | Pass | Fail | Not run | Not-run reason codes |
| --- | --- | ---: | ---: | ---: | --- |
| amazon | 0.2.44 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| anthropic | 0.2.87 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| anthropic-live | 0.4.4 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| apple-contacts | 0.1.33 | 6 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| apple-health | 0.2.18 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| apple-photos | 0.1.38 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| character-ai | 0.1.20 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| chase | 0.2.37 | 9 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| chatgpt | 0.3.37 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| claude-code | 0.3.41 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| codex | 0.3.24 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| coros-browser | 0.1.15 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| discord-browser | 0.1.31 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| doordash | 0.2.41 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| facebook | 0.1.23 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| fitbit | 0.1.17 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| garmin-browser | 0.1.20 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| github-browser | 0.3.34 | 5 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| gmail | 0.2.39 | 9 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| google-calendar | 0.1.37 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| google-contacts | 0.1.31 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| google-maps | 0.1.31 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| google-takeout | 0.1.37 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| groupme | 0.1.34 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| heb | 0.6.43 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| ical | 0.1.34 | 9 | 0 | 18 | `blocked-by:4.6-1a`, `control:ingest`, `input:delete-record`, `input:non-ascii-or-compound-key`, `input:separate-record-observation`, `input:signed-statement` |
| icloud-notes | 0.1.55 | 5 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| imessage | 0.1.35 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| instinct | 0.1.20 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| jellyfin | 0.2.34 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| linkedin | 0.3.55 | 5 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| meta | 0.4.53 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| mountain-project | 0.1.11 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| muse | 0.1.24 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| netflix-export | 0.1.40 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| notion | 0.1.34 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| oura | 0.1.37 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| oura-browser | 0.1.64 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| perplexity | 0.1.20 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| polar-flow | 0.1.12 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| readwise | 0.1.6 | 5 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| reddit | 0.4.22 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| shopify | 0.2.51 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| slack-browser | 0.1.19 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| spotify | 0.1.71 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| steam | 0.1.37 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| strava | 1.0.43 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| strava-browser | 0.1.62 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| tiktok | 0.3.25 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| twitter-archive | 0.1.34 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| uber | 1.0.43 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| usaa | 0.2.38 | 9 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| venmo | 0.2.42 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| whatsapp | 0.2.38 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| whatsapp-web | 0.1.21 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| wholefoods | 0.3.58 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| whoop | 0.1.39 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| whoop-browser | 0.1.14 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| x-browser | 0.1.33 | 7 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| ynab | 0.3.43 | 8 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
| youtube | 0.2.67 | 5 | 0 | 11 | `input:separate-record-observation`, `input:signed-statement` |
