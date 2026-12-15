# data-connectors conformance kit

Config for the PDPP conformance suite's thin kit (`packages/conformance-suite/ADAPTER-CONTRACT.md` in PDP-Connect/pdpp).
The pinned suite fetches inputs, captures fixture output and decides each result.

| File | What it is |
| --- | --- |
| `HOW-TO-RUN.md` | The command, output files and who fixes each kind of failure. |
| `ROLE-MAP.md` | The deployed entry (section 1) and the PDPP Core roles this repository plays (section 2). |
| `target.json` | Config: the published declarations by registry digest, unavailable registry inputs, and the file-input connectors and synthetic fixtures to run. |
| `answers.json` | Answers: profiles published, features the Collection Profile does not offer, limits of the fixture runs. |
| `statements/drafts/` | Unsigned statement drafts. They are not statements and must not be fed to a run until a person signs them. |
| `expected-results.json` | Measured verdict per `<document>:<rule id>`. |
| `PREDICTION.md`, `MEASURED.md` | The prediction written before the run, and the measured result with every miss explained. |
| `run.sh` | Pinned suite entry: `conformance/run.sh --suite <pdpp>/packages/conformance-suite --out <empty dir>`. Use `--only <connector>` to select a connector. |

No launcher: no role needs a running instance. No on-screen script: the owner's steps are on DataConnect's screens.

Use a clean checkout of PDP-Connect/pdpp at `540ebfcb4a891626907f98826dfe90ea73a12a21` from `after/connectors-intake-1212`. Install the suite and connector dependencies first. The run reads public GHCR artifacts and executes only the configured synthetic fixture runs. Its output includes raw captures, reports, exit statuses and `capture-sha256.txt`.
