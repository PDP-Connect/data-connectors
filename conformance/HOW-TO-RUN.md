# Run connector conformance

The suite checks the published declaration bytes listed in `target.json` and runs three connectors against synthetic local files: `ical`, `twitter-archive` and `claude-code`. It checks what the connectors emitted, not what DataConnect's server accepted. This kit does not start a product, sign in to a real account, test network/browser collection, or qualify the publisher.

## Run it

Install the dependencies of this repository and the PDP-Connect/pdpp suite. Use Linux with Bash, Git, Node, Python 3, and `nice`/`ionice`, plus access to the public GHCR artifacts. No product account or production data is needed. Check out the suite commit named by `pin=` in [run.sh](run.sh) and leave that checkout clean. Use a new empty output directory.

```sh
conformance/run.sh --suite /path/to/pdpp/packages/conformance-suite --out /path/to/empty-output
```

Append `--only ical` to run just one connector; repeat `--only` to select several while investigating. Make a full run for a full report. The current pin is `540ebfcb4a891626907f98826dfe90ea73a12a21`.

Start with `assess/*/assessment.json` for rule IDs, verdicts and reasons. Use `published/` and `pin-check.txt` for the exact declaration and registry digests. `runtime/<connector>/transcript.jsonl` and `exit.json` record what each fixture emitted and how it exited. `source/*/report.json` is the separate declaration source check. Keep `capture-sha256.txt` with the output. `assess/*/admissions.json` addresses admission, not whether a connector test passed.

- **Pass:** The suite observed enough evidence for this case. It does not certify the connector or other roles.
- **Fail:** The suite observed a mismatch. Read the rule and the underlying declaration or transcript before changing anything.
- **Not run:** A required rule had no usable input, control or statement. The reason tells you what is missing. It is not a pass.
- **Uncovered:** This run supplies no verdict for that artifact or behavior. Never count a missing registry artifact or an unselected connector as a pass. **Not applicable** is separate: the rule's condition did not apply.

## Who fixes the known gaps

| Result in [MEASURED.md](MEASURED.md) | Next step |
| --- | --- |
| `meta` and `spotify`, 4.6-3 | Connector maintainers fix the published primary-key field types: Meta's `liker_ordinal` is an integer; Spotify's `id` admits null. Check stored record identity compatibility before changing keys. |
| `steam`, 5.3-5 and 5.R875-1 | Connector maintainers fix the declared consent-time field in both named streams. A nullable epoch integer is not a date or date-time string. |
| 5.3-10, 5.R868-1, S12-predicate-based-grant-scoping-4; runtime S10-credential-handling-1 | The party responsible for each fact signs the exact statement and binding. Files in `statements/drafts/` are unsigned and not evidence. Publisher statements do not bring an unmeasured role into scope. |
| 5.6-4 and S12-predicate-based-grant-scoping-4-m; runtime receiver 4.2-2a | DataConnect must supply real period-record and derived-declaration captures and receiver-side evidence. A source declaration or a synthetic owner token cannot stand in for them. |
| 6.17-1; source consent-time annotation gap | Suite maintainers fix handling of an absent optional `selection_presets` and harmless annotation keywords. Verify present and absent variants; keep the family-case verdict and separate source diagnostic distinct. |
| Runtime delete 4.6-1a and compound/non-ASCII key 4.6-5a; admissions and nine unavailable artifacts | Add realistic producer fixtures and capture the actual output once the runner supports those inputs. Suite maintainers must separate runtime/publisher admission roles; registry owners must restore retrievable pinned artifacts. Keep them marked uncovered or not run until observed. |

## Moving the pin

Change the suite pin and runner invocation together only after the new suite confirms its connector-only input schema, artifact digest checks, fixture locations and `--out`/`--only` behavior. First compare one connector, then a full run; retain the new pins, transcripts and report. Keep the current runner until there is an equivalent external-actor entry point. Do not invent an AS, RS, discovery URL, statement, or runtime output to make the new suite accept this kit.

Do not edit `expected-results.json`, skip a connector, or change a pin just to turn a failure green. Fix the connector, the suite, or the missing evidence, then rerun.
