# Connector maker statement drafts

Five drafts for each of the 61 published connector rows in `conformance/RESULTS.md`. Reviewed at connector source `d63c51a3d4eb26858f8f5e146463adea63e13d2d` and suite `b779c0b35087859f647fb944e8e6cddc4dde7767`. Each slot records a connector key, version and published declaration digest.

**93 ready for maker review, 212 not ready. No draft is signed or measured.** The pinned declaration executor and the declaration leg of the mixed executor do not consume `--statements-dir`. A compatible suite must screen each reviewed statement against the exact subject before a run can show any attested evidence.

Review each `ready` entry against the cited source and the published bytes the suite actually reads. Version equality alone does not establish byte equality. Check subject, connector key, version, declaration digest, and pins. Keep `not-ready` slots out of signing input and do not send this entire tree to a signer. The groups with shared published digests require individual connector provenance confirmation; a shared digest is not proof of a bad release.

| Connector | Version | Root required | Time fields | Summary | Named scope | Static names |
| --- | --- | --- | --- | --- | --- | --- |
| amazon | 0.2.44 | N | R | N | N | N |
| anthropic | 0.2.87 | P | P | P | P | P |
| anthropic-live | 0.4.4 | P | P | P | P | P |
| apple-contacts | 0.1.33 | N | R | N | R | R |
| apple-health | 0.2.18 | N | R | R | N | N |
| apple-photos | 0.1.38 | N | R | R | R | R |
| character-ai | 0.1.20 | N | R | N | N | N |
| chase | 0.2.37 | N | R | R | R | R |
| chatgpt | 0.3.37 | N | R | R | N | N |
| claude-code | 0.3.41 | N | R | N | N | N |
| codex | 0.3.24 | N | R | N | N | N |
| coros-browser | 0.1.15 | R | R | R | N | N |
| discord-browser | 0.1.31 | N | R | N | R | R |
| doordash | 0.2.41 | N | R | N | N | N |
| facebook | 0.1.23 | N | R | N | N | N |
| fitbit | 0.1.17 | N | R | R | N | N |
| garmin-browser | 0.1.20 | R | R | R | N | N |
| github-browser | 0.3.34 | N | R | N | N | N |
| gmail | 0.2.39 | N | R | N | N | N |
| google-calendar | 0.1.37 | N | R | N | R | R |
| google-contacts | 0.1.31 | N | R | N | R | R |
| google-maps | 0.1.31 | N | R | N | N | N |
| google-takeout | 0.1.37 | N | R | N | N | N |
| groupme | 0.1.34 | N | R | N | N | N |
| heb | 0.6.43 | N | R | N | N | N |
| ical | 0.1.34 | N | R | R | R | R |
| icloud-notes | 0.1.55 | N | R | N | N | N |
| imessage | 0.1.35 | N | R | N | R | R |
| instinct | 0.1.20 | N | R | N | N | N |
| jellyfin | 0.2.34 | N | R | N | N | N |
| linkedin | 0.3.55 | N | R | N | N | N |
| meta | 0.4.53 | N | R | N | N | N |
| mountain-project | 0.1.11 | N | R | N | N | N |
| muse | 0.1.24 | N | R | N | N | N |
| netflix-export | 0.1.40 | N | R | N | N | N |
| notion | 0.1.34 | N | R | N | N | N |
| oura | 0.1.37 | P | P | P | P | P |
| oura-browser | 0.1.64 | P | P | P | P | P |
| perplexity | 0.1.20 | N | R | N | N | N |
| polar-flow | 0.1.12 | N | R | N | N | N |
| readwise | 0.1.6 | N | R | N | N | N |
| reddit | 0.4.22 | N | R | N | N | N |
| shopify | 0.2.51 | N | R | N | R | R |
| slack-browser | 0.1.19 | N | R | N | N | N |
| spotify | 0.1.71 | N | R | N | N | N |
| steam | 0.1.37 | N | R | N | N | N |
| strava | 1.0.43 | P | P | P | P | P |
| strava-browser | 0.1.62 | P | P | P | P | P |
| tiktok | 0.3.25 | N | R | N | N | N |
| twitter-archive | 0.1.34 | N | R | N | R | R |
| uber | 1.0.43 | N | R | N | R | R |
| usaa | 0.2.38 | N | R | R | R | R |
| venmo | 0.2.42 | N | R | N | N | N |
| whatsapp | 0.2.38 | N | R | N | R | R |
| whatsapp-web | 0.1.21 | N | R | N | N | N |
| wholefoods | 0.3.58 | N | R | N | N | N |
| whoop | 0.1.39 | N | R | N | N | N |
| whoop-browser | 0.1.14 | N | R | N | N | N |
| x-browser | 0.1.33 | N | R | N | N | N |
| ynab | 0.3.43 | N | R | R | N | N |
| youtube | 0.2.67 | N | R | N | N | N |

**R**: ready for maker review. **N**: not ready; each file identifies the missing proof. **P**: not ready due to shared publication digest; each file names its counterpart. Columns are Core records `5.3-10`, `5.R868-1`, `5.L877-1`, `S12-predicate-based-grant-scoping-3`, and `S12-predicate-based-grant-scoping-4`, in order. Ready means the described static fact has source evidence, not that the collection runtime or server was tested.
