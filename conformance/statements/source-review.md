# Follow-up source review of unsigned maker slots

Source: `PDP-Connect/data-connectors@b9e1f35ca4f4c1d98fb6e18661048f61bfae18d9`. This classifies the 212 previously not-ready slots only. All 93 previously ready slot files are unchanged. Read the manifest and collector entry for each of the 61 connectors and followed the additional output builders cited per slot. No product execution or test result is claimed.

**80 more slots have concrete supporting source for maker review. 132 must still stay out of signer input.** No product source changes, confirmed non-conformance verdicts, signatures, or new measured results.

| Record | Reviewed | Ready | Product fixes | Confirmed non-conformant | Disclosure-policy proof missing | Published subject unresolved | Output proof missing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `5.3-10` | 59 | 0 | 0 | 0 | 53 | 6 | 0 |
| `5.R868-1` | 6 | 0 | 0 | 0 | 0 | 6 | 0 |
| `5.L877-1` | 51 | 14 | 0 | 0 | 0 | 6 | 31 |
| `S12-predicate-based-grant-scoping-3` | 48 | 33 | 0 | 0 | 0 | 6 | 9 |
| `S12-predicate-based-grant-scoping-4` | 48 | 33 | 0 | 0 | 0 | 6 | 9 |

### What the decisions mean

- **Ready** means source supports this exact narrow maker-review draft. It does not authorize signing against a different version, prove the bytes served from a publisher, establish server consent enforcement or turn an unmeasured verdict into a pass. Before signing, verify the exact subject and check the original bound statement text.
- **Disclosure**: a required list shows what the schema declares. Pre-emit validation and fields that happen to appear in every observed collector output do not make them mandatory on every downstream disclosure. Obtain the maker's mandatory disclosure contract or an independently bound projection. Expanding root required fields blindly can remove legitimate field-selective disclosure.
- **Publication**: six connectors in three pairs share a measured declaration digest with their counterpart. This is not evidence that any connector is non-conformant. Obtain a connector-specific release receipt and immutable declaration bytes before certifying the subject; do not invent a new digest.
- **Output**: the recorded source shows a declared collection but does not settle every relevant summary branch or emitted label. Trace to the actual record-emission boundary. Protocol coverage messages, staging rows, and stream identifiers are not interchangeable. For example, GitHub stages day and summary entities together, then publishes one contribution aggregate (`connectors/github_browser/collector.ts:132–163,455–485`); that alone is not a mixed output of separate day and summary records.

### Decision per slot

| Connector | Record | Decision | Pinned evidence or next input |
| --- | --- | --- | --- |
| amazon | [5.3-10](slots/amazon/5.3-10.json) | disclosure | `connectors/amazon/manifest.json:77` |
| amazon | [5.L877-1](slots/amazon/5.L877-1.json) | ready | `connectors/amazon/index.ts:1201–1205,1391,1506,1535,2567–2572` |
| amazon | [S12-predicate-based-grant-scoping-3](slots/amazon/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/amazon/index.ts:1201–1205,1391,1506,1535,2567–2572` |
| amazon | [S12-predicate-based-grant-scoping-4](slots/amazon/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/amazon/index.ts:1201–1205,1391,1506,1535,2567–2572` |
| anthropic | [5.3-10](slots/anthropic/5.3-10.json) | publication | `connectors/anthropic/manifest.json:111` |
| anthropic | [5.R868-1](slots/anthropic/5.R868-1.json) | publication | `connectors/anthropic/manifest.json:111` |
| anthropic | [5.L877-1](slots/anthropic/5.L877-1.json) | publication | `connectors/anthropic/manifest.json:111` |
| anthropic | [S12-predicate-based-grant-scoping-3](slots/anthropic/S12-predicate-based-grant-scoping-3.json) | publication | `connectors/anthropic/manifest.json:111` |
| anthropic | [S12-predicate-based-grant-scoping-4](slots/anthropic/S12-predicate-based-grant-scoping-4.json) | publication | `connectors/anthropic/manifest.json:111` |
| anthropic-live | [5.3-10](slots/anthropic-live/5.3-10.json) | publication | `connectors/anthropic_live/manifest.json:73` |
| anthropic-live | [5.R868-1](slots/anthropic-live/5.R868-1.json) | publication | `connectors/anthropic_live/manifest.json:73` |
| anthropic-live | [5.L877-1](slots/anthropic-live/5.L877-1.json) | publication | `connectors/anthropic_live/manifest.json:73` |
| anthropic-live | [S12-predicate-based-grant-scoping-3](slots/anthropic-live/S12-predicate-based-grant-scoping-3.json) | publication | `connectors/anthropic_live/manifest.json:73` |
| anthropic-live | [S12-predicate-based-grant-scoping-4](slots/anthropic-live/S12-predicate-based-grant-scoping-4.json) | publication | `connectors/anthropic_live/manifest.json:73` |
| apple-contacts | [5.3-10](slots/apple-contacts/5.3-10.json) | disclosure | `connectors/apple_contacts/manifest.json:77` |
| apple-contacts | [5.L877-1](slots/apple-contacts/5.L877-1.json) | output | `connectors/apple_contacts/index.ts:424` |
| apple-health | [5.3-10](slots/apple-health/5.3-10.json) | disclosure | `connectors/apple_health/manifest.json:80` |
| apple-health | [S12-predicate-based-grant-scoping-3](slots/apple-health/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/apple_health/areas.ts:44–60`; `connectors/apple_health/index.ts:119–120,664–690,813–832,1175–1192` |
| apple-health | [S12-predicate-based-grant-scoping-4](slots/apple-health/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/apple_health/areas.ts:44–60`; `connectors/apple_health/index.ts:119–120,664–690,813–832,1175–1192` |
| apple-photos | [5.3-10](slots/apple-photos/5.3-10.json) | disclosure | `connectors/apple_photos/manifest.json:44` |
| character-ai | [5.3-10](slots/character-ai/5.3-10.json) | disclosure | `connectors/character_ai/manifest.json:52` |
| character-ai | [5.L877-1](slots/character-ai/5.L877-1.json) | ready | `connectors/character_ai/index.ts:1055–1061,1188–1197,1568,1715` |
| character-ai | [S12-predicate-based-grant-scoping-3](slots/character-ai/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/character_ai/index.ts:1055–1061,1188–1197,1568,1715` |
| character-ai | [S12-predicate-based-grant-scoping-4](slots/character-ai/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/character_ai/index.ts:1055–1061,1188–1197,1568,1715` |
| chase | [5.3-10](slots/chase/5.3-10.json) | disclosure | `connectors/chase/manifest.json:77` |
| chatgpt | [5.3-10](slots/chatgpt/5.3-10.json) | disclosure | `connectors/chatgpt/manifest.json:62` |
| chatgpt | [S12-predicate-based-grant-scoping-3](slots/chatgpt/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/chatgpt/index.ts:2710,2801,2915–2924,3318–3320,3668,3814,8195,8859`; `connectors/chatgpt/usage-stream.ts:81,791–807,940–955` |
| chatgpt | [S12-predicate-based-grant-scoping-4](slots/chatgpt/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/chatgpt/index.ts:2710,2801,2915–2924,3318–3320,3668,3814,8195,8859`; `connectors/chatgpt/usage-stream.ts:81,791–807,940–955` |
| claude-code | [5.3-10](slots/claude-code/5.3-10.json) | disclosure | `connectors/claude_code/manifest.json:63` |
| claude-code | [5.L877-1](slots/claude-code/5.L877-1.json) | output | `connectors/claude_code/index.ts:2549,2735` |
| claude-code | [S12-predicate-based-grant-scoping-3](slots/claude-code/S12-predicate-based-grant-scoping-3.json) | output | `connectors/claude_code/index.ts:2549,2735` |
| claude-code | [S12-predicate-based-grant-scoping-4](slots/claude-code/S12-predicate-based-grant-scoping-4.json) | output | `connectors/claude_code/index.ts:2549,2735` |
| codex | [5.3-10](slots/codex/5.3-10.json) | disclosure | `connectors/codex/manifest.json:70` |
| codex | [5.L877-1](slots/codex/5.L877-1.json) | output | `connectors/codex/index.ts:2961,2983,3075` |
| codex | [S12-predicate-based-grant-scoping-3](slots/codex/S12-predicate-based-grant-scoping-3.json) | output | `connectors/codex/index.ts:2961,2983,3075` |
| codex | [S12-predicate-based-grant-scoping-4](slots/codex/S12-predicate-based-grant-scoping-4.json) | output | `connectors/codex/index.ts:2961,2983,3075` |
| coros-browser | [S12-predicate-based-grant-scoping-3](slots/coros-browser/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/coros_browser/schemas.ts:15–21`; `connectors/coros_browser/index.ts:743–752,877–901` |
| coros-browser | [S12-predicate-based-grant-scoping-4](slots/coros-browser/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/coros_browser/schemas.ts:15–21`; `connectors/coros_browser/index.ts:743–752,877–901` |
| discord-browser | [5.3-10](slots/discord-browser/5.3-10.json) | disclosure | `connectors/discord_browser/manifest.json:50` |
| discord-browser | [5.L877-1](slots/discord-browser/5.L877-1.json) | output | `connectors/discord_browser/index.ts:944` |
| doordash | [5.3-10](slots/doordash/5.3-10.json) | disclosure | `connectors/doordash/manifest.json:74` |
| doordash | [5.L877-1](slots/doordash/5.L877-1.json) | ready | `connectors/doordash/index.ts:373–404,514` |
| doordash | [S12-predicate-based-grant-scoping-3](slots/doordash/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/doordash/index.ts:373–404,514` |
| doordash | [S12-predicate-based-grant-scoping-4](slots/doordash/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/doordash/index.ts:373–404,514` |
| facebook | [5.3-10](slots/facebook/5.3-10.json) | disclosure | `connectors/facebook/manifest.json:58` |
| facebook | [5.L877-1](slots/facebook/5.L877-1.json) | output | `connectors/facebook/collect.ts:713,889,948` |
| facebook | [S12-predicate-based-grant-scoping-3](slots/facebook/S12-predicate-based-grant-scoping-3.json) | output | `connectors/facebook/collect.ts:713,889,948` |
| facebook | [S12-predicate-based-grant-scoping-4](slots/facebook/S12-predicate-based-grant-scoping-4.json) | output | `connectors/facebook/collect.ts:713,889,948` |
| fitbit | [5.3-10](slots/fitbit/5.3-10.json) | disclosure | `connectors/fitbit/manifest.json:71` |
| fitbit | [S12-predicate-based-grant-scoping-3](slots/fitbit/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/fitbit/schemas.ts:53–54`; `connectors/fitbit/collect.ts:711,1422–1427,1550–1554` |
| fitbit | [S12-predicate-based-grant-scoping-4](slots/fitbit/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/fitbit/schemas.ts:53–54`; `connectors/fitbit/collect.ts:711,1422–1427,1550–1554` |
| garmin-browser | [S12-predicate-based-grant-scoping-3](slots/garmin-browser/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/garmin_browser/schemas.ts:16–24`; `connectors/garmin_browser/index.ts:1191–1225,1666–1716` |
| garmin-browser | [S12-predicate-based-grant-scoping-4](slots/garmin-browser/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/garmin_browser/schemas.ts:16–24`; `connectors/garmin_browser/index.ts:1191–1225,1666–1716` |
| github-browser | [5.3-10](slots/github-browser/5.3-10.json) | disclosure | `connectors/github_browser/manifest.json:60` |
| github-browser | [5.L877-1](slots/github-browser/5.L877-1.json) | ready | `connectors/github_browser/collector.ts:76–79,132–163,455–485`; `connectors/github_browser/index.ts:262–272` |
| github-browser | [S12-predicate-based-grant-scoping-3](slots/github-browser/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/github_browser/collector.ts:76–79,132–163,455–485`; `connectors/github_browser/index.ts:262–272` |
| github-browser | [S12-predicate-based-grant-scoping-4](slots/github-browser/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/github_browser/collector.ts:76–79,132–163,455–485`; `connectors/github_browser/index.ts:262–272` |
| gmail | [5.3-10](slots/gmail/5.3-10.json) | disclosure | `connectors/gmail/manifest.json:85` |
| gmail | [5.L877-1](slots/gmail/5.L877-1.json) | ready | `connectors/gmail/index.ts:1160,1308–1312,1638–1642,2048,4700,5152–5157,5397–5429` |
| gmail | [S12-predicate-based-grant-scoping-3](slots/gmail/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/gmail/index.ts:1160,1308–1312,1638–1642,2048,4700,5152–5157,5397–5429` |
| gmail | [S12-predicate-based-grant-scoping-4](slots/gmail/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/gmail/index.ts:1160,1308–1312,1638–1642,2048,4700,5152–5157,5397–5429` |
| google-calendar | [5.3-10](slots/google-calendar/5.3-10.json) | disclosure | `connectors/google_calendar/manifest.json:108` |
| google-calendar | [5.L877-1](slots/google-calendar/5.L877-1.json) | output | `connectors/google_calendar/index.ts:359` |
| google-contacts | [5.3-10](slots/google-contacts/5.3-10.json) | disclosure | `connectors/google_contacts/manifest.json:104` |
| google-contacts | [5.L877-1](slots/google-contacts/5.L877-1.json) | output | `connectors/google_contacts/index.ts:253` |
| google-maps | [5.3-10](slots/google-maps/5.3-10.json) | disclosure | `connectors/google_maps/manifest.json:94` |
| google-maps | [5.L877-1](slots/google-maps/5.L877-1.json) | output | `connectors/google_maps/index.ts:233` |
| google-maps | [S12-predicate-based-grant-scoping-3](slots/google-maps/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/google_maps/index.ts:223–235,309–324,375–391,509–515` |
| google-maps | [S12-predicate-based-grant-scoping-4](slots/google-maps/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/google_maps/index.ts:223–235,309–324,375–391,509–515` |
| google-takeout | [5.3-10](slots/google-takeout/5.3-10.json) | disclosure | `connectors/google_takeout/manifest.json:48` |
| google-takeout | [5.L877-1](slots/google-takeout/5.L877-1.json) | output | `connectors/google_takeout/index.ts:243` |
| google-takeout | [S12-predicate-based-grant-scoping-3](slots/google-takeout/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/google_takeout/index.ts:182–243,274–312,329–377,530–563` |
| google-takeout | [S12-predicate-based-grant-scoping-4](slots/google-takeout/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/google_takeout/index.ts:182–243,274–312,329–377,530–563` |
| groupme | [5.3-10](slots/groupme/5.3-10.json) | disclosure | `connectors/groupme/manifest.json:70` |
| groupme | [5.L877-1](slots/groupme/5.L877-1.json) | ready | `connectors/groupme/index.ts:1488,1848,2020,2056,2191,2786–2816` |
| groupme | [S12-predicate-based-grant-scoping-3](slots/groupme/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/groupme/index.ts:1488,1848,2020,2056,2191,2786–2816` |
| groupme | [S12-predicate-based-grant-scoping-4](slots/groupme/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/groupme/index.ts:1488,1848,2020,2056,2191,2786–2816` |
| heb | [5.3-10](slots/heb/5.3-10.json) | disclosure | `connectors/heb/manifest.json:78` |
| heb | [5.L877-1](slots/heb/5.L877-1.json) | output | `connectors/heb/index.ts:2009` |
| heb | [S12-predicate-based-grant-scoping-3](slots/heb/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/heb/index.ts:2009,2029,2792,3039–3054` |
| heb | [S12-predicate-based-grant-scoping-4](slots/heb/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/heb/index.ts:2009,2029,2792,3039–3054` |
| ical | [5.3-10](slots/ical/5.3-10.json) | disclosure | `connectors/ical/manifest.json:42` |
| icloud-notes | [5.3-10](slots/icloud-notes/5.3-10.json) | disclosure | `connectors/icloud_notes/manifest.json:52` |
| icloud-notes | [5.L877-1](slots/icloud-notes/5.L877-1.json) | ready | `connectors/icloud_notes/index.ts:1237,1364,1512,1603` |
| icloud-notes | [S12-predicate-based-grant-scoping-3](slots/icloud-notes/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/icloud_notes/index.ts:1237,1364,1512,1603` |
| icloud-notes | [S12-predicate-based-grant-scoping-4](slots/icloud-notes/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/icloud_notes/index.ts:1237,1364,1512,1603` |
| imessage | [5.3-10](slots/imessage/5.3-10.json) | disclosure | `connectors/imessage/manifest.json:49` |
| imessage | [5.L877-1](slots/imessage/5.L877-1.json) | output | `connectors/imessage/index.ts:497` |
| instinct | [5.3-10](slots/instinct/5.3-10.json) | disclosure | `connectors/instinct/manifest.json:52` |
| instinct | [5.L877-1](slots/instinct/5.L877-1.json) | output | `connectors/instinct/index.ts:968` |
| instinct | [S12-predicate-based-grant-scoping-3](slots/instinct/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/instinct/index.ts:952–971,1050–1080,1203,1225,1360,1382,1810,2054` |
| instinct | [S12-predicate-based-grant-scoping-4](slots/instinct/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/instinct/index.ts:952–971,1050–1080,1203,1225,1360,1382,1810,2054` |
| jellyfin | [5.3-10](slots/jellyfin/5.3-10.json) | disclosure | `connectors/jellyfin/manifest.json:103` |
| jellyfin | [5.L877-1](slots/jellyfin/5.L877-1.json) | ready | `connectors/jellyfin/index.ts:937,1085–1094,1461–1468` |
| jellyfin | [S12-predicate-based-grant-scoping-3](slots/jellyfin/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/jellyfin/index.ts:937,1085–1094,1461–1468` |
| jellyfin | [S12-predicate-based-grant-scoping-4](slots/jellyfin/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/jellyfin/index.ts:937,1085–1094,1461–1468` |
| linkedin | [5.3-10](slots/linkedin/5.3-10.json) | disclosure | `connectors/linkedin/manifest.json:57` |
| linkedin | [5.L877-1](slots/linkedin/5.L877-1.json) | output | `connectors/linkedin/index.ts:1148` |
| linkedin | [S12-predicate-based-grant-scoping-3](slots/linkedin/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/linkedin/index.ts:925–932,974–979,1054–1063,1092–1108,1140–1151` |
| linkedin | [S12-predicate-based-grant-scoping-4](slots/linkedin/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/linkedin/index.ts:925–932,974–979,1054–1063,1092–1108,1140–1151` |
| meta | [5.3-10](slots/meta/5.3-10.json) | disclosure | `connectors/meta/manifest.json:50` |
| meta | [5.L877-1](slots/meta/5.L877-1.json) | output | `connectors/meta/index.ts:2649` |
| meta | [S12-predicate-based-grant-scoping-3](slots/meta/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/meta/index.ts:2649,2661,2676,2775,2878,2949` |
| meta | [S12-predicate-based-grant-scoping-4](slots/meta/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/meta/index.ts:2649,2661,2676,2775,2878,2949` |
| mountain-project | [5.3-10](slots/mountain-project/5.3-10.json) | disclosure | `connectors/mountain_project/manifest.json:66` |
| mountain-project | [5.L877-1](slots/mountain-project/5.L877-1.json) | output | `connectors/mountain_project/index.ts:545` |
| mountain-project | [S12-predicate-based-grant-scoping-3](slots/mountain-project/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/mountain_project/index.ts:93–95,533–545,661,709–715,736–744` |
| mountain-project | [S12-predicate-based-grant-scoping-4](slots/mountain-project/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/mountain_project/index.ts:93–95,533–545,661,709–715,736–744` |
| muse | [5.3-10](slots/muse/5.3-10.json) | disclosure | `connectors/muse/manifest.json:47` |
| muse | [5.L877-1](slots/muse/5.L877-1.json) | output | `connectors/muse/index.ts:628,1102,1555` |
| muse | [S12-predicate-based-grant-scoping-3](slots/muse/S12-predicate-based-grant-scoping-3.json) | output | `connectors/muse/index.ts:628,1102,1555` |
| muse | [S12-predicate-based-grant-scoping-4](slots/muse/S12-predicate-based-grant-scoping-4.json) | output | `connectors/muse/index.ts:628,1102,1555` |
| netflix-export | [5.3-10](slots/netflix-export/5.3-10.json) | disclosure | `connectors/netflix_export/manifest.json:84` |
| netflix-export | [5.L877-1](slots/netflix-export/5.L877-1.json) | ready | `connectors/netflix_export/index.ts:282–289,391,449–455` |
| netflix-export | [S12-predicate-based-grant-scoping-3](slots/netflix-export/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/netflix_export/index.ts:282–289,391,449–455` |
| netflix-export | [S12-predicate-based-grant-scoping-4](slots/netflix-export/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/netflix_export/index.ts:282–289,391,449–455` |
| notion | [5.3-10](slots/notion/5.3-10.json) | disclosure | `connectors/notion/manifest.json:70` |
| notion | [5.L877-1](slots/notion/5.L877-1.json) | output | `connectors/notion/index.ts:361` |
| notion | [S12-predicate-based-grant-scoping-3](slots/notion/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/notion/index.ts:313–324,348–365,438–463` |
| notion | [S12-predicate-based-grant-scoping-4](slots/notion/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/notion/index.ts:313–324,348–365,438–463` |
| oura | [5.3-10](slots/oura/5.3-10.json) | publication | `connectors/oura/manifest.json:70` |
| oura | [5.R868-1](slots/oura/5.R868-1.json) | publication | `connectors/oura/manifest.json:70` |
| oura | [5.L877-1](slots/oura/5.L877-1.json) | publication | `connectors/oura/manifest.json:70` |
| oura | [S12-predicate-based-grant-scoping-3](slots/oura/S12-predicate-based-grant-scoping-3.json) | publication | `connectors/oura/manifest.json:70` |
| oura | [S12-predicate-based-grant-scoping-4](slots/oura/S12-predicate-based-grant-scoping-4.json) | publication | `connectors/oura/manifest.json:70` |
| oura-browser | [5.3-10](slots/oura-browser/5.3-10.json) | publication | `connectors/oura_browser/manifest.json:49` |
| oura-browser | [5.R868-1](slots/oura-browser/5.R868-1.json) | publication | `connectors/oura_browser/manifest.json:49` |
| oura-browser | [5.L877-1](slots/oura-browser/5.L877-1.json) | publication | `connectors/oura_browser/manifest.json:49` |
| oura-browser | [S12-predicate-based-grant-scoping-3](slots/oura-browser/S12-predicate-based-grant-scoping-3.json) | publication | `connectors/oura_browser/manifest.json:49` |
| oura-browser | [S12-predicate-based-grant-scoping-4](slots/oura-browser/S12-predicate-based-grant-scoping-4.json) | publication | `connectors/oura_browser/manifest.json:49` |
| perplexity | [5.3-10](slots/perplexity/5.3-10.json) | disclosure | `connectors/perplexity/manifest.json:55` |
| perplexity | [5.L877-1](slots/perplexity/5.L877-1.json) | output | `connectors/perplexity/index.ts:1424` |
| perplexity | [S12-predicate-based-grant-scoping-3](slots/perplexity/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/perplexity/index.ts:1424,1577–1585,1630–1680,1705–1742` |
| perplexity | [S12-predicate-based-grant-scoping-4](slots/perplexity/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/perplexity/index.ts:1424,1577–1585,1630–1680,1705–1742` |
| polar-flow | [5.3-10](slots/polar-flow/5.3-10.json) | disclosure | `connectors/polar_flow/manifest.json:218` |
| polar-flow | [5.L877-1](slots/polar-flow/5.L877-1.json) | output | `connectors/polar_flow/index.ts:721` |
| polar-flow | [S12-predicate-based-grant-scoping-3](slots/polar-flow/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/polar_flow/schemas.ts:25–32`; `connectors/polar_flow/index.ts:709–737,1134–1146,1170–1204` |
| polar-flow | [S12-predicate-based-grant-scoping-4](slots/polar-flow/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/polar_flow/schemas.ts:25–32`; `connectors/polar_flow/index.ts:709–737,1134–1146,1170–1204` |
| readwise | [5.3-10](slots/readwise/5.3-10.json) | disclosure | `connectors/readwise/manifest.json:73` |
| readwise | [5.L877-1](slots/readwise/5.L877-1.json) | ready | `connectors/readwise/index.ts:15,44,70–99,113–124`; `connectors/readwise/api.ts:87–136` |
| readwise | [S12-predicate-based-grant-scoping-3](slots/readwise/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/readwise/index.ts:15,44,70–99,113–124`; `connectors/readwise/api.ts:87–136` |
| readwise | [S12-predicate-based-grant-scoping-4](slots/readwise/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/readwise/index.ts:15,44,70–99,113–124`; `connectors/readwise/api.ts:87–136` |
| reddit | [5.3-10](slots/reddit/5.3-10.json) | disclosure | `connectors/reddit/manifest.json:89` |
| reddit | [5.L877-1](slots/reddit/5.L877-1.json) | ready | `connectors/reddit/index.ts:567–575,739–809,912–918` |
| reddit | [S12-predicate-based-grant-scoping-3](slots/reddit/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/reddit/index.ts:567–575,739–809,912–918` |
| reddit | [S12-predicate-based-grant-scoping-4](slots/reddit/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/reddit/index.ts:567–575,739–809,912–918` |
| shopify | [5.3-10](slots/shopify/5.3-10.json) | disclosure | `connectors/shopify/manifest.json:45` |
| shopify | [5.L877-1](slots/shopify/5.L877-1.json) | output | `connectors/shopify/index.ts:1905` |
| slack-browser | [5.3-10](slots/slack-browser/5.3-10.json) | disclosure | `connectors/slack_browser/manifest.json:56` |
| slack-browser | [5.L877-1](slots/slack-browser/5.L877-1.json) | output | `connectors/slack_browser/collector.ts:341,765–778,1755` |
| slack-browser | [S12-predicate-based-grant-scoping-3](slots/slack-browser/S12-predicate-based-grant-scoping-3.json) | output | `connectors/slack_browser/collector.ts:341,765–778,1755` |
| slack-browser | [S12-predicate-based-grant-scoping-4](slots/slack-browser/S12-predicate-based-grant-scoping-4.json) | output | `connectors/slack_browser/collector.ts:341,765–778,1755` |
| spotify | [5.3-10](slots/spotify/5.3-10.json) | disclosure | `connectors/spotify/manifest.json:50` |
| spotify | [5.L877-1](slots/spotify/5.L877-1.json) | output | `connectors/spotify/index.ts:3275,3373,3726` |
| spotify | [S12-predicate-based-grant-scoping-3](slots/spotify/S12-predicate-based-grant-scoping-3.json) | output | `connectors/spotify/index.ts:3275,3373,3726` |
| spotify | [S12-predicate-based-grant-scoping-4](slots/spotify/S12-predicate-based-grant-scoping-4.json) | output | `connectors/spotify/index.ts:3275,3373,3726` |
| steam | [5.3-10](slots/steam/5.3-10.json) | disclosure | `connectors/steam/manifest.json:81` |
| steam | [5.L877-1](slots/steam/5.L877-1.json) | output | `connectors/steam/index.ts:592,625,775–779,982` |
| steam | [S12-predicate-based-grant-scoping-3](slots/steam/S12-predicate-based-grant-scoping-3.json) | output | `connectors/steam/index.ts:592,625,775–779,982` |
| steam | [S12-predicate-based-grant-scoping-4](slots/steam/S12-predicate-based-grant-scoping-4.json) | output | `connectors/steam/index.ts:592,625,775–779,982` |
| strava | [5.3-10](slots/strava/5.3-10.json) | publication | `connectors/strava/manifest.json:77` |
| strava | [5.R868-1](slots/strava/5.R868-1.json) | publication | `connectors/strava/manifest.json:77` |
| strava | [5.L877-1](slots/strava/5.L877-1.json) | publication | `connectors/strava/manifest.json:77` |
| strava | [S12-predicate-based-grant-scoping-3](slots/strava/S12-predicate-based-grant-scoping-3.json) | publication | `connectors/strava/manifest.json:77` |
| strava | [S12-predicate-based-grant-scoping-4](slots/strava/S12-predicate-based-grant-scoping-4.json) | publication | `connectors/strava/manifest.json:77` |
| strava-browser | [5.3-10](slots/strava-browser/5.3-10.json) | publication | `connectors/strava_browser/manifest.json:53` |
| strava-browser | [5.R868-1](slots/strava-browser/5.R868-1.json) | publication | `connectors/strava_browser/manifest.json:53` |
| strava-browser | [5.L877-1](slots/strava-browser/5.L877-1.json) | publication | `connectors/strava_browser/manifest.json:53` |
| strava-browser | [S12-predicate-based-grant-scoping-3](slots/strava-browser/S12-predicate-based-grant-scoping-3.json) | publication | `connectors/strava_browser/manifest.json:53` |
| strava-browser | [S12-predicate-based-grant-scoping-4](slots/strava-browser/S12-predicate-based-grant-scoping-4.json) | publication | `connectors/strava_browser/manifest.json:53` |
| tiktok | [5.3-10](slots/tiktok/5.3-10.json) | disclosure | `connectors/tiktok/manifest.json:50` |
| tiktok | [5.L877-1](slots/tiktok/5.L877-1.json) | output | `connectors/tiktok/index.ts:1320` |
| tiktok | [S12-predicate-based-grant-scoping-3](slots/tiktok/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/tiktok/index.ts:223–246,1212,1320,1563,1981,2060–2085,2118–2268` |
| tiktok | [S12-predicate-based-grant-scoping-4](slots/tiktok/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/tiktok/index.ts:223–246,1212,1320,1563,1981,2060–2085,2118–2268` |
| twitter-archive | [5.3-10](slots/twitter-archive/5.3-10.json) | disclosure | `connectors/twitter_archive/manifest.json:42` |
| twitter-archive | [5.L877-1](slots/twitter-archive/5.L877-1.json) | output | `connectors/twitter_archive/index.ts:120` |
| uber | [5.3-10](slots/uber/5.3-10.json) | disclosure | `connectors/uber/manifest.json:45` |
| uber | [5.L877-1](slots/uber/5.L877-1.json) | output | `connectors/uber/index.ts:659` |
| usaa | [5.3-10](slots/usaa/5.3-10.json) | disclosure | `connectors/usaa/manifest.json:76` |
| venmo | [5.3-10](slots/venmo/5.3-10.json) | disclosure | `connectors/venmo/manifest.json:90` |
| venmo | [5.L877-1](slots/venmo/5.L877-1.json) | output | `connectors/venmo/index.ts:514` |
| venmo | [S12-predicate-based-grant-scoping-3](slots/venmo/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/venmo/index.ts:514,931–941,992,1065–1085` |
| venmo | [S12-predicate-based-grant-scoping-4](slots/venmo/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/venmo/index.ts:514,931–941,992,1065–1085` |
| whatsapp | [5.3-10](slots/whatsapp/5.3-10.json) | disclosure | `connectors/whatsapp/manifest.json:93` |
| whatsapp | [5.L877-1](slots/whatsapp/5.L877-1.json) | output | `connectors/whatsapp/index.ts:200` |
| whatsapp-web | [5.3-10](slots/whatsapp-web/5.3-10.json) | disclosure | `connectors/whatsapp_web/manifest.json:53` |
| whatsapp-web | [5.L877-1](slots/whatsapp-web/5.L877-1.json) | ready | `connectors/whatsapp_web/index.ts:97–100,1773,1831,1937,2010,2274,2360–2364` |
| whatsapp-web | [S12-predicate-based-grant-scoping-3](slots/whatsapp-web/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/whatsapp_web/index.ts:97–100,1773,1831,1937,2010,2274,2360–2364` |
| whatsapp-web | [S12-predicate-based-grant-scoping-4](slots/whatsapp-web/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/whatsapp_web/index.ts:97–100,1773,1831,1937,2010,2274,2360–2364` |
| wholefoods | [5.3-10](slots/wholefoods/5.3-10.json) | disclosure | `connectors/wholefoods/manifest.json:48` |
| wholefoods | [5.L877-1](slots/wholefoods/5.L877-1.json) | ready | `connectors/wholefoods/index.ts:263,954–989,1073,1267–1276` |
| wholefoods | [S12-predicate-based-grant-scoping-3](slots/wholefoods/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/wholefoods/index.ts:263,954–989,1073,1267–1276` |
| wholefoods | [S12-predicate-based-grant-scoping-4](slots/wholefoods/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/wholefoods/index.ts:263,954–989,1073,1267–1276` |
| whoop | [5.3-10](slots/whoop/5.3-10.json) | disclosure | `connectors/whoop/manifest.json:49` |
| whoop | [5.L877-1](slots/whoop/5.L877-1.json) | ready | `connectors/whoop/index.ts:431–464,532,599–601` |
| whoop | [S12-predicate-based-grant-scoping-3](slots/whoop/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/whoop/index.ts:431–464,532,599–601` |
| whoop | [S12-predicate-based-grant-scoping-4](slots/whoop/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/whoop/index.ts:431–464,532,599–601` |
| whoop-browser | [5.3-10](slots/whoop-browser/5.3-10.json) | disclosure | `connectors/whoop_browser/manifest.json:39` |
| whoop-browser | [5.L877-1](slots/whoop-browser/5.L877-1.json) | output | `connectors/whoop_browser/index.ts:720` |
| whoop-browser | [S12-predicate-based-grant-scoping-3](slots/whoop-browser/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/whoop_browser/schemas.ts:13–14`; `connectors/whoop_browser/index.ts:713–721,741–750,1012–1020` |
| whoop-browser | [S12-predicate-based-grant-scoping-4](slots/whoop-browser/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/whoop_browser/schemas.ts:13–14`; `connectors/whoop_browser/index.ts:713–721,741–750,1012–1020` |
| x-browser | [5.3-10](slots/x-browser/5.3-10.json) | disclosure | `connectors/x_browser/manifest.json:50` |
| x-browser | [5.L877-1](slots/x-browser/5.L877-1.json) | output | `connectors/x_browser/index.ts:1189` |
| x-browser | [S12-predicate-based-grant-scoping-3](slots/x-browser/S12-predicate-based-grant-scoping-3.json) | ready | `connectors/x_browser/index.ts:382–392,523–566,1158–1190,1987` |
| x-browser | [S12-predicate-based-grant-scoping-4](slots/x-browser/S12-predicate-based-grant-scoping-4.json) | ready | `connectors/x_browser/index.ts:382–392,523–566,1158–1190,1987` |
| ynab | [5.3-10](slots/ynab/5.3-10.json) | disclosure | `connectors/ynab/manifest.json:77` |
| ynab | [S12-predicate-based-grant-scoping-3](slots/ynab/S12-predicate-based-grant-scoping-3.json) | output | `connectors/ynab/manifest.json:77` |
| ynab | [S12-predicate-based-grant-scoping-4](slots/ynab/S12-predicate-based-grant-scoping-4.json) | output | `connectors/ynab/manifest.json:77` |
| youtube | [5.3-10](slots/youtube/5.3-10.json) | disclosure | `connectors/youtube/manifest.json:48` |
| youtube | [5.L877-1](slots/youtube/5.L877-1.json) | output | `connectors/youtube/index.ts:1280–1296,1696–1715,2063–2119` |
| youtube | [S12-predicate-based-grant-scoping-3](slots/youtube/S12-predicate-based-grant-scoping-3.json) | output | `connectors/youtube/index.ts:1280–1296,1696–1715,2063–2119` |
| youtube | [S12-predicate-based-grant-scoping-4](slots/youtube/S12-predicate-based-grant-scoping-4.json) | output | `connectors/youtube/index.ts:1280–1296,1696–1715,2063–2119` |
