# Second source review of unsigned connector statements

Source: `PDP-Connect/data-connectors@f7181de8bc73af6e883beb469b62fd0fac7755e8`. This review updates only the 132 slots that were not ready at that pin. **47 are now ready for maker review; 85 have a precise evidence blocker.** None was signed, measured, or certified; no product changes and no confirmed non-conformance were established.

| Core record | Reviewed | Ready | Fixed | Non-conformant | Still blocked |
| --- | ---: | ---: | ---: | ---: | --- |
| `5.3-10` | 59 | 0 | 0 | 0 | 59 (disclosure floor, publication) |
| `5.R868-1` | 6 | 0 | 0 | 0 | 6 (publication) |
| `5.L877-1` | 37 | 29 | 0 | 0 | 8 (publication, summary emission) |
| `S12-predicate-based-grant-scoping-3` | 15 | 9 | 0 | 0 | 6 (publication) |
| `S12-predicate-based-grant-scoping-4` | 15 | 9 | 0 | 0 | 6 (publication) |

## Why the remaining evidence matters

- **Disclosure floor (53):** [Frozen Core lines 800–802](https://github.com/PDP-Connect/pdpp/blob/b779c0b35087859f647fb944e8e6cddc4dde7767/packages/conformance-suite/spec/spec-core.md#L800-L802) put the policy directly in each stream schema's root `required`. They distinguish selection from full-record validation. A second manifest property, a guessed list copied from collector output, and marking all ingestion-mandatory fields nonprojectable would change disclosure meaning. The 53 pinned source manifests and their declared primary-key fields were rechecked; none had an identified mandatory field omitted on the evidence searched. Six require every listed property but leave the schema open; closed names cannot be inferred. Needed: each maker's authoritative per-stream mandatory-disclosure field set for the exact release.
- **Publication (30):** `published-declarations.json` really repeats a blob digest across three pairs. That is a committed mapping, not an independently checked publication receipt. The generator binds each kit to its own connector key, version and repository URL; it separately computes a generated kit-declaration digest. Even truly identical immutable blob content would not turn an attestation for one subject into an attestation for another subject. Needed: a release receipt binding the connector key, version and exact bytes. Relevant same-run artifacts are `connector-kits` and `conformance-batch-*` from CI run 50733950728; their metadata exists, but the actual release bytes and binding were not verified here. No new digest was invented.
- **Output (2):** `claude-code` and `codex` now have fixed-label evidence, but the remaining summary slots await one fact: whether independently emitted summary payloads share their detail stream, including the normal session-output and gated local-inventory paths. A field in a session entity is not a separate summary record. No failure inferred from an ambiguous builder.

## Each slot

| Connector | Record | Decision | Evidence or receipt location |
| --- | --- | --- | --- |
| amazon | [5.3-10](slots/amazon/5.3-10.json) | disclosure | `connectors/amazon/manifest.json:77` |
| anthropic | [5.3-10](slots/anthropic/5.3-10.json) | publication | `conformance/v3/published-declarations.json:7`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic | [5.R868-1](slots/anthropic/5.R868-1.json) | publication | `conformance/v3/published-declarations.json:7`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic | [5.L877-1](slots/anthropic/5.L877-1.json) | publication | `conformance/v3/published-declarations.json:7`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic | [S12-predicate-based-grant-scoping-3](slots/anthropic/S12-predicate-based-grant-scoping-3.json) | publication | `conformance/v3/published-declarations.json:7`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic | [S12-predicate-based-grant-scoping-4](slots/anthropic/S12-predicate-based-grant-scoping-4.json) | publication | `conformance/v3/published-declarations.json:7`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic-live | [5.3-10](slots/anthropic-live/5.3-10.json) | publication | `conformance/v3/published-declarations.json:9`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic-live | [5.R868-1](slots/anthropic-live/5.R868-1.json) | publication | `conformance/v3/published-declarations.json:9`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic-live | [5.L877-1](slots/anthropic-live/5.L877-1.json) | publication | `conformance/v3/published-declarations.json:9`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic-live | [S12-predicate-based-grant-scoping-3](slots/anthropic-live/S12-predicate-based-grant-scoping-3.json) | publication | `conformance/v3/published-declarations.json:9`; `conformance/v3/generate-kits.mjs:17–23` |
| anthropic-live | [S12-predicate-based-grant-scoping-4](slots/anthropic-live/S12-predicate-based-grant-scoping-4.json) | publication | `conformance/v3/published-declarations.json:9`; `conformance/v3/generate-kits.mjs:17–23` |
| apple-contacts | [5.3-10](slots/apple-contacts/5.3-10.json) | disclosure | `connectors/apple_contacts/manifest.json:77` |
| apple-contacts | [5.L877-1](slots/apple-contacts/5.L877-1.json) | ready | `connectors/apple_contacts/index.ts:424,465,766,800` |
| apple-health | [5.3-10](slots/apple-health/5.3-10.json) | disclosure | `connectors/apple_health/manifest.json:80` |
| apple-photos | [5.3-10](slots/apple-photos/5.3-10.json) | disclosure | `connectors/apple_photos/manifest.json:44` |
| character-ai | [5.3-10](slots/character-ai/5.3-10.json) | disclosure | `connectors/character_ai/manifest.json:52` |
| chase | [5.3-10](slots/chase/5.3-10.json) | disclosure | `connectors/chase/manifest.json:77` |
| chatgpt | [5.3-10](slots/chatgpt/5.3-10.json) | disclosure | `connectors/chatgpt/manifest.json:62` |
| claude-code | [5.3-10](slots/claude-code/5.3-10.json) | disclosure | `connectors/claude_code/manifest.json:63` |
| claude-code | [5.L877-1](slots/claude-code/5.L877-1.json) | output | `connectors/claude_code/index.ts:2549,2735` |
| claude-code | [S12-predicate-based-grant-scoping-3](slots/claude-code/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/claude_code/index.ts:149–180,548–602,1122,1182,1243,1355,2724–2739,2763–2799` |
| claude-code | [S12-predicate-based-grant-scoping-4](slots/claude-code/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/claude_code/index.ts:149–180,548–602,1122,1182,1243,1355,2724–2739,2763–2799` |
| codex | [5.3-10](slots/codex/5.3-10.json) | disclosure | `connectors/codex/manifest.json:70` |
| codex | [5.L877-1](slots/codex/5.L877-1.json) | output | `connectors/codex/index.ts:2961,2983,3075` |
| codex | [S12-predicate-based-grant-scoping-3](slots/codex/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/codex/index.ts:763,793,859,942,969,1404–1466,2952–2964,2983–2989,3024–3032,3075–3081` |
| codex | [S12-predicate-based-grant-scoping-4](slots/codex/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/codex/index.ts:763,793,859,942,969,1404–1466,2952–2964,2983–2989,3024–3032,3075–3081` |
| discord-browser | [5.3-10](slots/discord-browser/5.3-10.json) | disclosure | `connectors/discord_browser/manifest.json:50` |
| discord-browser | [5.L877-1](slots/discord-browser/5.L877-1.json) | ready | `connectors/discord_browser/index.ts:144–148,944,977,1007,1068` |
| doordash | [5.3-10](slots/doordash/5.3-10.json) | disclosure | `connectors/doordash/manifest.json:74` |
| facebook | [5.3-10](slots/facebook/5.3-10.json) | disclosure | `connectors/facebook/manifest.json:58` |
| facebook | [5.L877-1](slots/facebook/5.L877-1.json) | ready | `connectors/facebook/collect.ts:713,754,821,860–889,913–948,969–970,1035–1065` |
| facebook | [S12-predicate-based-grant-scoping-3](slots/facebook/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/facebook/collect.ts:713,754,821,860–889,913–948,969–970,1035–1065` |
| facebook | [S12-predicate-based-grant-scoping-4](slots/facebook/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/facebook/collect.ts:713,754,821,860–889,913–948,969–970,1035–1065` |
| fitbit | [5.3-10](slots/fitbit/5.3-10.json) | disclosure | `connectors/fitbit/manifest.json:71` |
| github-browser | [5.3-10](slots/github-browser/5.3-10.json) | disclosure | `connectors/github_browser/manifest.json:60` |
| gmail | [5.3-10](slots/gmail/5.3-10.json) | disclosure | `connectors/gmail/manifest.json:85` |
| google-calendar | [5.3-10](slots/google-calendar/5.3-10.json) | disclosure | `connectors/google_calendar/manifest.json:108` |
| google-calendar | [5.L877-1](slots/google-calendar/5.L877-1.json) | ready | `connectors/google_calendar/index.ts:359,628` |
| google-contacts | [5.3-10](slots/google-contacts/5.3-10.json) | disclosure | `connectors/google_contacts/manifest.json:104` |
| google-contacts | [5.L877-1](slots/google-contacts/5.L877-1.json) | ready | `connectors/google_contacts/index.ts:253,409` |
| google-maps | [5.3-10](slots/google-maps/5.3-10.json) | disclosure | `connectors/google_maps/manifest.json:94` |
| google-maps | [5.L877-1](slots/google-maps/5.L877-1.json) | ready | `connectors/google_maps/index.ts:227–256,309–324,375–391,636–703` |
| google-takeout | [5.3-10](slots/google-takeout/5.3-10.json) | disclosure | `connectors/google_takeout/manifest.json:48` |
| google-takeout | [5.L877-1](slots/google-takeout/5.L877-1.json) | ready | `connectors/google_takeout/index.ts:182–243,274–312,329–377,530–563` |
| groupme | [5.3-10](slots/groupme/5.3-10.json) | disclosure | `connectors/groupme/manifest.json:70` |
| heb | [5.3-10](slots/heb/5.3-10.json) | disclosure | `connectors/heb/manifest.json:78` |
| heb | [5.L877-1](slots/heb/5.L877-1.json) | ready | `connectors/heb/index.ts:2009,2029,2792,3044–3051` |
| ical | [5.3-10](slots/ical/5.3-10.json) | disclosure | `connectors/ical/manifest.json:42` |
| icloud-notes | [5.3-10](slots/icloud-notes/5.3-10.json) | disclosure | `connectors/icloud_notes/manifest.json:52` |
| imessage | [5.3-10](slots/imessage/5.3-10.json) | disclosure | `connectors/imessage/manifest.json:49` |
| imessage | [5.L877-1](slots/imessage/5.L877-1.json) | ready | `connectors/imessage/index.ts:497–510,556–568,846–854` |
| instinct | [5.3-10](slots/instinct/5.3-10.json) | disclosure | `connectors/instinct/manifest.json:52` |
| instinct | [5.L877-1](slots/instinct/5.L877-1.json) | ready | `connectors/instinct/index.ts:952–971,1050–1080,1203,1225,1360,1382,1810,2054` |
| jellyfin | [5.3-10](slots/jellyfin/5.3-10.json) | disclosure | `connectors/jellyfin/manifest.json:103` |
| linkedin | [5.3-10](slots/linkedin/5.3-10.json) | disclosure | `connectors/linkedin/manifest.json:57` |
| linkedin | [5.L877-1](slots/linkedin/5.L877-1.json) | ready | `connectors/linkedin/index.ts:925–932,974–979,1054–1063,1092–1108,1131–1167` |
| meta | [5.3-10](slots/meta/5.3-10.json) | disclosure | `connectors/meta/manifest.json:50` |
| meta | [5.L877-1](slots/meta/5.L877-1.json) | ready | `connectors/meta/index.ts:2649,2661,2676,2775,2871–2880` |
| mountain-project | [5.3-10](slots/mountain-project/5.3-10.json) | disclosure | `connectors/mountain_project/manifest.json:66` |
| mountain-project | [5.L877-1](slots/mountain-project/5.L877-1.json) | ready | `connectors/mountain_project/index.ts:533–545,661,709–715,736–744` |
| muse | [5.3-10](slots/muse/5.3-10.json) | disclosure | `connectors/muse/manifest.json:47` |
| muse | [5.L877-1](slots/muse/5.L877-1.json) | ready | `connectors/muse/index.ts:106–113,621–632,953,1102,1355–1360,1705,1818–1823,1877,1932,2041,2075` |
| muse | [S12-predicate-based-grant-scoping-3](slots/muse/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/muse/index.ts:106–113,621–632,953,1102,1355–1360,1705,1818–1823,1877,1932,2041,2075` |
| muse | [S12-predicate-based-grant-scoping-4](slots/muse/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/muse/index.ts:106–113,621–632,953,1102,1355–1360,1705,1818–1823,1877,1932,2041,2075` |
| netflix-export | [5.3-10](slots/netflix-export/5.3-10.json) | disclosure | `connectors/netflix_export/manifest.json:84` |
| notion | [5.3-10](slots/notion/5.3-10.json) | disclosure | `connectors/notion/manifest.json:70` |
| notion | [5.L877-1](slots/notion/5.L877-1.json) | ready | `connectors/notion/index.ts:340–361,438–463` |
| oura | [5.3-10](slots/oura/5.3-10.json) | publication | `conformance/v3/published-declarations.json:58`; `conformance/v3/generate-kits.mjs:17–23` |
| oura | [5.R868-1](slots/oura/5.R868-1.json) | publication | `conformance/v3/published-declarations.json:58`; `conformance/v3/generate-kits.mjs:17–23` |
| oura | [5.L877-1](slots/oura/5.L877-1.json) | publication | `conformance/v3/published-declarations.json:58`; `conformance/v3/generate-kits.mjs:17–23` |
| oura | [S12-predicate-based-grant-scoping-3](slots/oura/S12-predicate-based-grant-scoping-3.json) | publication | `conformance/v3/published-declarations.json:58`; `conformance/v3/generate-kits.mjs:17–23` |
| oura | [S12-predicate-based-grant-scoping-4](slots/oura/S12-predicate-based-grant-scoping-4.json) | publication | `conformance/v3/published-declarations.json:58`; `conformance/v3/generate-kits.mjs:17–23` |
| oura-browser | [5.3-10](slots/oura-browser/5.3-10.json) | publication | `conformance/v3/published-declarations.json:60`; `conformance/v3/generate-kits.mjs:17–23` |
| oura-browser | [5.R868-1](slots/oura-browser/5.R868-1.json) | publication | `conformance/v3/published-declarations.json:60`; `conformance/v3/generate-kits.mjs:17–23` |
| oura-browser | [5.L877-1](slots/oura-browser/5.L877-1.json) | publication | `conformance/v3/published-declarations.json:60`; `conformance/v3/generate-kits.mjs:17–23` |
| oura-browser | [S12-predicate-based-grant-scoping-3](slots/oura-browser/S12-predicate-based-grant-scoping-3.json) | publication | `conformance/v3/published-declarations.json:60`; `conformance/v3/generate-kits.mjs:17–23` |
| oura-browser | [S12-predicate-based-grant-scoping-4](slots/oura-browser/S12-predicate-based-grant-scoping-4.json) | publication | `conformance/v3/published-declarations.json:60`; `conformance/v3/generate-kits.mjs:17–23` |
| perplexity | [5.3-10](slots/perplexity/5.3-10.json) | disclosure | `connectors/perplexity/manifest.json:55` |
| perplexity | [5.L877-1](slots/perplexity/5.L877-1.json) | ready | `connectors/perplexity/index.ts:1424,1577–1585,1630–1680,1705–1742` |
| polar-flow | [5.3-10](slots/polar-flow/5.3-10.json) | disclosure | `connectors/polar_flow/manifest.json:218` |
| polar-flow | [5.L877-1](slots/polar-flow/5.L877-1.json) | ready | `connectors/polar_flow/schemas.ts:25–32`; `connectors/polar_flow/index.ts:709–737,1134–1151` |
| readwise | [5.3-10](slots/readwise/5.3-10.json) | disclosure | `connectors/readwise/manifest.json:73` |
| reddit | [5.3-10](slots/reddit/5.3-10.json) | disclosure | `connectors/reddit/manifest.json:89` |
| shopify | [5.3-10](slots/shopify/5.3-10.json) | disclosure | `connectors/shopify/manifest.json:45` |
| shopify | [5.L877-1](slots/shopify/5.L877-1.json) | ready | `connectors/shopify/index.ts:128,1892–1924` |
| slack-browser | [5.3-10](slots/slack-browser/5.3-10.json) | disclosure | `connectors/slack_browser/manifest.json:56` |
| slack-browser | [5.L877-1](slots/slack-browser/5.L877-1.json) | ready | `connectors/slack_browser/collector.ts:140–167,332–341,473,493,535,760–778,1530–1559,1753–1757` |
| slack-browser | [S12-predicate-based-grant-scoping-3](slots/slack-browser/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/slack_browser/collector.ts:140–167,332–341,473,493,535,760–778,1530–1559,1753–1757` |
| slack-browser | [S12-predicate-based-grant-scoping-4](slots/slack-browser/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/slack_browser/collector.ts:140–167,332–341,473,493,535,760–778,1530–1559,1753–1757` |
| spotify | [5.3-10](slots/spotify/5.3-10.json) | disclosure | `connectors/spotify/manifest.json:50` |
| spotify | [5.L877-1](slots/spotify/5.L877-1.json) | ready | `connectors/spotify/index.ts:48–59,3267–3275,3574,3630,3673,3701–3726`; `connectors/spotify/mobile.ts:244` |
| spotify | [S12-predicate-based-grant-scoping-3](slots/spotify/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/spotify/index.ts:48–59,3267–3275,3574,3630,3673,3701–3726`; `connectors/spotify/mobile.ts:244` |
| spotify | [S12-predicate-based-grant-scoping-4](slots/spotify/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/spotify/index.ts:48–59,3267–3275,3574,3630,3673,3701–3726`; `connectors/spotify/mobile.ts:244` |
| steam | [5.3-10](slots/steam/5.3-10.json) | disclosure | `connectors/steam/manifest.json:81` |
| steam | [5.L877-1](slots/steam/5.L877-1.json) | ready | `connectors/steam/index.ts:567–592,625,691–697,776–782,909–915,982` |
| steam | [S12-predicate-based-grant-scoping-3](slots/steam/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/steam/index.ts:567–592,625,691–697,776–782,909–915,982` |
| steam | [S12-predicate-based-grant-scoping-4](slots/steam/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/steam/index.ts:567–592,625,691–697,776–782,909–915,982` |
| strava | [5.3-10](slots/strava/5.3-10.json) | publication | `conformance/v3/published-declarations.json:74`; `conformance/v3/generate-kits.mjs:17–23` |
| strava | [5.R868-1](slots/strava/5.R868-1.json) | publication | `conformance/v3/published-declarations.json:74`; `conformance/v3/generate-kits.mjs:17–23` |
| strava | [5.L877-1](slots/strava/5.L877-1.json) | publication | `conformance/v3/published-declarations.json:74`; `conformance/v3/generate-kits.mjs:17–23` |
| strava | [S12-predicate-based-grant-scoping-3](slots/strava/S12-predicate-based-grant-scoping-3.json) | publication | `conformance/v3/published-declarations.json:74`; `conformance/v3/generate-kits.mjs:17–23` |
| strava | [S12-predicate-based-grant-scoping-4](slots/strava/S12-predicate-based-grant-scoping-4.json) | publication | `conformance/v3/published-declarations.json:74`; `conformance/v3/generate-kits.mjs:17–23` |
| strava-browser | [5.3-10](slots/strava-browser/5.3-10.json) | publication | `conformance/v3/published-declarations.json:76`; `conformance/v3/generate-kits.mjs:17–23` |
| strava-browser | [5.R868-1](slots/strava-browser/5.R868-1.json) | publication | `conformance/v3/published-declarations.json:76`; `conformance/v3/generate-kits.mjs:17–23` |
| strava-browser | [5.L877-1](slots/strava-browser/5.L877-1.json) | publication | `conformance/v3/published-declarations.json:76`; `conformance/v3/generate-kits.mjs:17–23` |
| strava-browser | [S12-predicate-based-grant-scoping-3](slots/strava-browser/S12-predicate-based-grant-scoping-3.json) | publication | `conformance/v3/published-declarations.json:76`; `conformance/v3/generate-kits.mjs:17–23` |
| strava-browser | [S12-predicate-based-grant-scoping-4](slots/strava-browser/S12-predicate-based-grant-scoping-4.json) | publication | `conformance/v3/published-declarations.json:76`; `conformance/v3/generate-kits.mjs:17–23` |
| tiktok | [5.3-10](slots/tiktok/5.3-10.json) | disclosure | `connectors/tiktok/manifest.json:50` |
| tiktok | [5.L877-1](slots/tiktok/5.L877-1.json) | ready | `connectors/tiktok/index.ts:223–246,1320,1563,1981–2085,2118–2268` |
| twitter-archive | [5.3-10](slots/twitter-archive/5.3-10.json) | disclosure | `connectors/twitter_archive/manifest.json:42` |
| twitter-archive | [5.L877-1](slots/twitter-archive/5.L877-1.json) | ready | `connectors/twitter_archive/index.ts:120,222` |
| uber | [5.3-10](slots/uber/5.3-10.json) | disclosure | `connectors/uber/manifest.json:45` |
| uber | [5.L877-1](slots/uber/5.L877-1.json) | ready | `connectors/uber/index.ts:650–659,688–690` |
| usaa | [5.3-10](slots/usaa/5.3-10.json) | disclosure | `connectors/usaa/manifest.json:76` |
| venmo | [5.3-10](slots/venmo/5.3-10.json) | disclosure | `connectors/venmo/manifest.json:90` |
| venmo | [5.L877-1](slots/venmo/5.L877-1.json) | ready | `connectors/venmo/index.ts:514,931–941,992,1065–1085` |
| whatsapp | [5.3-10](slots/whatsapp/5.3-10.json) | disclosure | `connectors/whatsapp/manifest.json:93` |
| whatsapp | [5.L877-1](slots/whatsapp/5.L877-1.json) | ready | `connectors/whatsapp/index.ts:200,285,847,1220` |
| whatsapp-web | [5.3-10](slots/whatsapp-web/5.3-10.json) | disclosure | `connectors/whatsapp_web/manifest.json:53` |
| wholefoods | [5.3-10](slots/wholefoods/5.3-10.json) | disclosure | `connectors/wholefoods/manifest.json:48` |
| whoop | [5.3-10](slots/whoop/5.3-10.json) | disclosure | `connectors/whoop/manifest.json:49` |
| whoop-browser | [5.3-10](slots/whoop-browser/5.3-10.json) | disclosure | `connectors/whoop_browser/manifest.json:39` |
| whoop-browser | [5.L877-1](slots/whoop-browser/5.L877-1.json) | ready | `connectors/whoop_browser/schemas.ts:13–14`; `connectors/whoop_browser/index.ts:713–721,737–741,940–949` |
| x-browser | [5.3-10](slots/x-browser/5.3-10.json) | disclosure | `connectors/x_browser/manifest.json:50` |
| x-browser | [5.L877-1](slots/x-browser/5.L877-1.json) | ready | `connectors/x_browser/index.ts:382–392,523–566,1189,1987` |
| ynab | [5.3-10](slots/ynab/5.3-10.json) | disclosure | `connectors/ynab/manifest.json:77` |
| ynab | [S12-predicate-based-grant-scoping-3](slots/ynab/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/ynab/index.ts:1183–1195,1484–1493,1579–1581,1704,2034,2193,2304,2477,2646` |
| ynab | [S12-predicate-based-grant-scoping-4](slots/ynab/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/ynab/index.ts:1183–1195,1484–1493,1579–1581,1704,2034,2193,2304,2477,2646` |
| youtube | [5.3-10](slots/youtube/5.3-10.json) | disclosure | `connectors/youtube/manifest.json:48` |
| youtube | [5.L877-1](slots/youtube/5.L877-1.json) | ready | `connectors/youtube/index.ts:1696–1715,1863–1899,1997,2032,2063–2079,2119` |
| youtube | [S12-predicate-based-grant-scoping-3](slots/youtube/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/youtube/index.ts:1696–1715,1863–1899,1997,2032,2063–2079,2119` |
| youtube | [S12-predicate-based-grant-scoping-4](slots/youtube/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/youtube/index.ts:1696–1715,1863–1899,1997,2032,2063–2079,2119` |
