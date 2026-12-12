# data-connectors conformance kit

Config for the PDPP conformance suite's thin kit (`packages/conformance-suite/ADAPTER-CONTRACT.md` in PDP-Connect/pdpp).
It holds no code that decides a result.

| File | What it is |
| --- | --- |
| `ROLE-MAP.md` | The deployed entry (section 1) and the PDPP Core roles this repository plays (section 2). |
| `target.json` | Config: the published declarations by registry digest, the file-input connectors to run, and their synthetic inputs. |
| `answers.json` | Answers: profiles published, features the Collection Profile does not offer, limits of the fixture runs. |
| `statements/drafts/` | Unsigned statement drafts. They are not statements and must not be fed to a run until a person signs them. |
| `expected-results.json` | Measured verdict per `<document>:<rule id>`. |
| `PREDICTION.md`, `MEASURED.md` | The prediction written before the run, and the measured result with every miss explained. |
| `run.sh` | One command: `conformance/run.sh --suite <pdpp>/packages/conformance-suite --out <new dir>`. |

No launcher: no role needs a running instance. No on-screen script: the owner's steps are on DataConnect's screens.
